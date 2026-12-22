import { forEachSseLine, parseSseRecord, splitRedactedThinking } from "../shared/stream-helpers.ts";
import type { StreamResult } from "../types.ts";

/**
 * Extract all text deltas from a GLM SSE event. Same chatglm/z.ai backend
 * shape as the CN parser: incremental `parts[].content[].text` chunks followed
 * by full accumulated copies.
 */
function extractGlmIntlText(data: Record<string, unknown>): string {
	let out = "";
	if (data.parts && Array.isArray(data.parts)) {
		for (const part of data.parts) {
			if (!part || typeof part !== "object") continue;
			const p = part as Record<string, unknown>;
			const content = p.content;
			if (Array.isArray(content)) {
				for (const c of content) {
					if (c && typeof c === "object") {
						const cc = c as Record<string, unknown>;
						if (cc.type === "text" && typeof cc.text === "string") out += cc.text;
					}
				}
			}
		}
	}
	if (out) return out;
	const t =
		data.text ??
		data.content ??
		data.delta ??
		(typeof data.message === "string" ? data.message : undefined);
	return typeof t === "string" ? t : "";
}

export async function parseGlmIntlStream(
	body: ReadableStream<Uint8Array>,
	onDelta?: (delta: string) => void,
): Promise<StreamResult> {
	let fullText = "";

	function appendDelta(delta: string): void {
		if (!delta) return;
		if (delta.startsWith(fullText)) {
			const newPart = delta.slice(fullText.length);
			if (newPart) {
				fullText += newPart;
				onDelta?.(newPart);
			}
		} else {
			fullText += delta;
			onDelta?.(delta);
		}
	}

	function processLine(line: string): void {
		if (!line.startsWith("data:")) return;
		const dataStr = line.slice(5).trim();
		const data = parseSseRecord(dataStr);
		if (!data) return;
		appendDelta(extractGlmIntlText(data));
	}

	await forEachSseLine(body, processLine);

	const split = splitRedactedThinking(fullText);
	return {
		text: split.text,
		thinkingText: split.thinkingText,
	};
}
