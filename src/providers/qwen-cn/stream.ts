import { forEachSseLine, parseSseJson } from "../shared/stream-helpers.ts";
import { TagAccumulator } from "../shared/tag-accumulator.ts";
import type { StreamResult } from "../types.ts";

function extractCnDelta(data: Record<string, unknown>): string {
	let delta = "";
	const inner = data.data as Record<string, unknown> | undefined;
	const messages = inner?.messages as Array<{ content?: string }> | undefined;
	if (messages && Array.isArray(messages)) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg?.content && typeof msg.content === "string") {
				delta = msg.content;
				break;
			}
		}
	}
	if (!delta) {
		const choices = data.choices as Array<{ delta?: { content?: string } }> | undefined;
		delta = choices?.[0]?.delta?.content ?? "";
		if (!delta && inner) {
			const t = inner.text ?? inner.content ?? inner.delta;
			delta = typeof t === "string" ? t : "";
		}
		if (!delta) {
			const comm = data.communication as { text?: string; content?: string } | undefined;
			delta = comm?.text ?? comm?.content ?? "";
		}
		if (!delta) {
			const t = data.text ?? data.content ?? data.delta;
			delta = typeof t === "string" ? t : "";
		}
	}
	return typeof delta === "string" ? delta : "";
}

export async function parseQwenCnStream(
	body: ReadableStream<Uint8Array>,
	onDelta?: (delta: string) => void,
): Promise<StreamResult> {
	const acc = new TagAccumulator();
	let lastExtractedContent = "";

	const processLine = (line: string) => {
		if (!line) {
			return;
		}
		if (line.startsWith("event:")) {
			return;
		}
		if (!line.startsWith("data:")) {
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
		const delta = extractCnDelta(d);

		if (typeof delta !== "string" || !delta) {
			return;
		}

		if (delta.length > lastExtractedContent.length && delta.startsWith(lastExtractedContent)) {
			const newPart = delta.slice(lastExtractedContent.length);
			lastExtractedContent = delta;
			if (newPart) {
				acc.pushDelta(newPart);
				onDelta?.(newPart);
			}
		} else if (delta !== lastExtractedContent) {
			lastExtractedContent = delta;
			acc.pushDelta(delta);
			onDelta?.(delta);
		}
	};

	await forEachSseLine(body, processLine);

	acc.flush();
	return {
		text: acc.text.trim(),
		thinkingText: acc.thinkingText.trim(),
	};
}
