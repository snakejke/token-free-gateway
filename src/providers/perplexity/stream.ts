import { forEachSseLine, parseSseRecord, splitRedactedThinking } from "../shared/stream-helpers.ts";
import type { StreamResult } from "../types.ts";

export async function parsePerplexityStream(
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
		const d = data as Record<string, unknown>;
		const delta = d.text ?? d.content ?? d.delta;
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
