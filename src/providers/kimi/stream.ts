import { forEachSseLine, parseSseRecord, splitRedactedThinking } from "../shared/stream-helpers.ts";
import type { StreamResult } from "../types.ts";

export async function parseKimiStream(
	body: ReadableStream<Uint8Array>,
	onDelta?: (delta: string) => void,
): Promise<StreamResult> {
	let fullText = "";

	function processLine(line: string): void {
		if (!line.startsWith("data:")) return;
		const dataStr = line.slice(5).trim();
		if (dataStr === "[DONE]" || !dataStr) return;
		const data = parseSseRecord(dataStr);
		if (!data) return;
		const choices = data.choices as Array<{ delta?: { content?: string } }> | undefined;
		const d = data as Record<string, unknown>;
		const delta = choices?.[0]?.delta?.content ?? d.text ?? d.content ?? d.delta;
		if (typeof delta === "string" && delta) {
			fullText += delta;
			onDelta?.(delta);
		}
	}

	await forEachSseLine(body, processLine);

	const split = splitRedactedThinking(fullText);
	return {
		text: split.text,
		thinkingText: split.thinkingText,
	};
}
