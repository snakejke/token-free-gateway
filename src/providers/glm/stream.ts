import { forEachSseLine, parseSseRecord, splitRedactedThinking } from "../shared/stream-helpers.ts";
import type { StreamResult } from "../types.ts";

/**
 * Extract all text deltas from a chatglm.cn SSE event.
 *
 * The backend sends `parts[].content[]` where `type === "text"` items hold the
 * response text. Each event normally carries one small incremental chunk, and
 * the final 1–2 events repeat the *full accumulated* text. Non-text items
 * (`think`, `tool_calls`, etc.) are ignored here.
 */
function extractGlmText(data: Record<string, unknown>): string {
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
			} else if (typeof content === "string") {
				out += content;
			}
		}
	}
	if (out) return out;

	const choices = data.choices;
	if (Array.isArray(choices) && choices.length > 0) {
		const choice = choices[0] as Record<string, unknown>;
		const d = choice.delta as Record<string, unknown> | undefined;
		if (d && typeof d.content === "string") return d.content;
	}

	const t =
		data.text ??
		data.content ??
		data.delta ??
		(typeof data.message === "string" ? data.message : undefined);
	return typeof t === "string" ? t : "";
}

export async function parseGlmStream(
	body: ReadableStream<Uint8Array>,
	onDelta?: (delta: string) => void,
): Promise<StreamResult> {
	let fullText = "";

	/**
	 * chatglm.cn streams *incremental* text chunks, then a couple of *full
	 * accumulated* copies at the end. Append each chunk; if the incoming text is
	 * a cumulative prefix of what we've already built (e.g. a re-sent snapshot or
	 * a growing-prefix backend), only push the added tail so we never duplicate.
	 */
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
		appendDelta(extractGlmText(data));
	}

	await forEachSseLine(body, processLine);

	const split = splitRedactedThinking(fullText);
	return {
		text: split.text,
		thinkingText: split.thinkingText,
	};
}
