/**
 * Claude Web SSE stream parser.
 * Handles multiple Claude response formats including thinking blocks.
 */

import { forEachSseLine } from "../shared/stream-helpers.ts";
import type { StreamResult } from "../types.ts";

/** Wire shape of one Claude SSE event (fields we read; the rest is ignored). */
interface ClaudeSsePayload {
	type?: unknown;
	delta?: { text?: unknown } | string | null;
	text?: unknown;
	content?: unknown;
	content_block?: { type?: unknown } | null;
	choices?: Array<{ delta?: { content?: unknown } | null } | null> | null;
}

function extractDelta(data: ClaudeSsePayload): string | undefined {
	const delta = data.delta;
	if (
		data.type === "content_block_delta" &&
		typeof delta === "object" &&
		delta !== null &&
		typeof delta.text === "string"
	) {
		return delta.text;
	}
	if (typeof data.text === "string") return data.text;
	if (typeof data.content === "string") return data.content;
	if (typeof delta === "string") return delta;
	const choiceContent = data.choices?.[0]?.delta?.content;
	if (typeof choiceContent === "string") return choiceContent;
	return undefined;
}

function parseSseData(dataStr: string): ClaudeSsePayload | null {
	if (!dataStr || dataStr === "[DONE]") return null;
	try {
		return JSON.parse(dataStr) as ClaudeSsePayload;
	} catch {
		return null;
	}
}

function stripInlineThinkTags(text: string): { text: string; thinking: string } {
	const open = text.indexOf("<think>");
	if (open === -1) return { text, thinking: "" };
	const close = text.indexOf("</think>", open);
	if (close === -1) return { text, thinking: "" };
	return {
		text: text.slice(0, open) + text.slice(close + 8),
		thinking: text.slice(open + 7, close),
	};
}

class Accumulator {
	text = "";
	thinkingText = "";
	private inThinking = false;

	processLine(line: string, onDelta?: (delta: string) => void): void {
		if (!line.startsWith("data:")) return;
		const data = parseSseData(line.slice(5).trim());
		if (!data) return;

		if (data.type === "content_block_start" && data.content_block?.type === "thinking") {
			this.inThinking = true;
			return;
		}
		if (data.type === "content_block_stop" && this.inThinking) {
			this.inThinking = false;
			return;
		}

		const delta = extractDelta(data);
		if (!delta) return;

		if (this.inThinking) {
			this.thinkingText += delta;
		} else {
			this.text += delta;
			onDelta?.(delta);
		}
	}
}

export async function parseClaudeStream(
	body: ReadableStream<Uint8Array>,
	onDelta?: (delta: string) => void,
): Promise<StreamResult> {
	const acc = new Accumulator();

	await forEachSseLine(body, (line) => acc.processLine(line, onDelta));

	const stripped = stripInlineThinkTags(acc.text);
	return {
		text: stripped.text.trim(),
		thinkingText: (acc.thinkingText + stripped.thinking).trim(),
	};
}
