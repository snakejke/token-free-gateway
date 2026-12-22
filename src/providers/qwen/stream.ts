import { forEachSseLine, parseSseJson } from "../shared/stream-helpers.ts";
import { TagAccumulator } from "../shared/tag-accumulator.ts";
import type { StreamResult } from "../types.ts";

export async function parseQwenStream(
	body: ReadableStream<Uint8Array>,
	onDelta?: (delta: string) => void,
): Promise<StreamResult> {
	const acc = new TagAccumulator();

	await forEachSseLine(body, (line) => processLine(line, acc, onDelta));

	acc.flush();
	return {
		text: acc.text.trim(),
		thinkingText: acc.thinkingText.trim(),
	};
}

function processLine(line: string, acc: TagAccumulator, onDelta?: (delta: string) => void) {
	if (!line?.startsWith("data:")) {
		return;
	}

	const dataStr = line.slice(5).trim();
	if (dataStr === "[DONE]" || !dataStr) {
		return;
	}

	const data = parseSseJson(dataStr);
	if (!data || typeof data !== "object") {
		return;
	}

	const d = data as Record<string, unknown>;
	const choices = d.choices as Array<{ delta?: { content?: string; phase?: string } }> | undefined;
	const rawDelta = choices?.[0]?.delta;
	const delta =
		rawDelta?.content ??
		(typeof d.text === "string" ? d.text : undefined) ??
		(typeof d.content === "string" ? d.content : undefined) ??
		(typeof d.delta === "string" ? d.delta : undefined);
	const phase = rawDelta?.phase ?? (typeof d.phase === "string" ? d.phase : undefined);

	if (typeof delta === "string" && delta) {
		// Route thinking phase to thinkingText, don't stream it as answer content
		if (phase === "think") {
			acc.pushDelta(delta, "thinking");
			return;
		}
		// Also handle legacy "Thinking Process:" prefix without phase tag as thinking
		if (!phase && delta.startsWith("Thinking Process:")) {
			acc.pushDelta(delta, "thinking");
			return;
		}
		acc.pushDelta(delta);
		onDelta?.(delta);
	}
}
