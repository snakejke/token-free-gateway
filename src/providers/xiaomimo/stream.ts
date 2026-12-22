import { forEachSseLine, parseSseJson } from "../shared/stream-helpers.ts";
import { TagAccumulator } from "../shared/tag-accumulator.ts";
import type { StreamResult } from "../types.ts";

function processMimoContent(
	chunk: string,
	acc: TagAccumulator,
	onDelta: ((d: string) => void) | undefined,
) {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip NUL bytes from stream
	const content = chunk.replace(/\x00/g, "");
	if (!content) return;
	const before = acc.text.length;
	acc.pushDelta(content);
	const delta = acc.text.slice(before);
	if (delta) {
		onDelta?.(delta);
	}
}

export async function parseXiaomiMimoStream(
	body: ReadableStream<Uint8Array>,
	onDelta?: (delta: string) => void,
): Promise<StreamResult> {
	const acc = new TagAccumulator();
	let currentSseEvent = "";
	let accumulatedContent = "";
	const processLine = (line: string) => {
		if (!line) {
			return;
		}
		if (line.startsWith("event:")) {
			const event = line.slice(6).trim();
			currentSseEvent = event;
			return;
		}
		if (!line.startsWith("data:")) {
			return;
		}

		const dataStr = line.slice(5).trim();
		if (dataStr === "[DONE]" || !dataStr) {
			return;
		}

		try {
			const data = parseSseJson(dataStr) as Record<string, unknown> | null;
			if (!data) {
				return;
			}

			// Only process content-bearing events; ignore dialogId, finish, usage etc.
			// But do handle error/sensitive events as text so empty response is avoided.
			if (
				currentSseEvent &&
				!["message", "error", "sensitive_query", "sensitive_title"].includes(currentSseEvent)
			) {
				return;
			}

			if (data.content && typeof data.content === "string") {
				processMimoContent(data.content, acc, onDelta);
				return;
			}

			const choices = data.choices as Array<{ delta?: { content?: string } }> | undefined;
			const delta = choices?.[0]?.delta?.content ?? data.text ?? data.delta;
			if (typeof delta === "string" && delta) {
				if (delta.length > accumulatedContent.length) {
					const newDelta = delta.slice(accumulatedContent.length);
					accumulatedContent = delta;
					if (newDelta) {
						const before = acc.text.length;
						acc.pushDelta(newDelta);
						const textDelta = acc.text.slice(before);
						if (textDelta) {
							onDelta?.(textDelta);
						}
					}
				}
			}
		} catch {
			if (dataStr.length > 0 && !dataStr.startsWith("{")) {
				const before = acc.text.length;
				acc.pushDelta(dataStr);
				const delta = acc.text.slice(before);
				if (delta) {
					onDelta?.(delta);
				}
			}
		}
	};

	await forEachSseLine(body, processLine);

	acc.flush();
	return {
		text: acc.text,
		thinkingText: acc.thinkingText,
	};
}
