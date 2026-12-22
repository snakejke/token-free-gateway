/**
 * Wrap a string (typically buffered SSE text) into a single-chunk
 * ReadableStream<Uint8Array>.
 */
export function textToStream(text: string): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

/** Parse one SSE `data:` payload; null on [DONE]/empty/invalid JSON. */
export function parseSseJson(dataStr: string): unknown | null {
	if (!dataStr || dataStr === "[DONE]") return null;
	try {
		return JSON.parse(dataStr) as unknown;
	} catch {
		return null;
	}
}

/** Like parseSseJson, but only JSON objects pass (arrays/null rejected). */
export function parseSseRecord(dataStr: string): Record<string, unknown> | null {
	const v = parseSseJson(dataStr);
	return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
}

/**
 * Read an SSE byte stream, invoking `onLine` for each non-empty trimmed
 * line (plus a final trimmed flush of the leftover buffer). Shared loop
 * for every provider stream parser.
 */
export async function forEachSseLine(
	body: ReadableStream<Uint8Array>,
	onLine: (line: string) => void,
): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				if (buffer.trim()) onLine(buffer.trim());
				break;
			}
			const chunk = decoder.decode(value, { stream: true });
			const combined = buffer + chunk;
			const parts = combined.split("\n");
			buffer = parts.pop() || "";
			for (const part of parts) {
				const trimmed = part.trim();
				if (trimmed) onLine(trimmed);
			}
		}
	} finally {
		reader.releaseLock();
	}
}

export function splitRedactedThinking(full: string): { text: string; thinkingText: string } {
	let thinkingText = "";
	const re = /<redacted_thinking>([\s\S]*?)<\/redacted_thinking>/gi;
	for (let m = re.exec(full); m !== null; m = re.exec(full)) {
		thinkingText += (thinkingText ? "\n" : "") + (m[1]?.trim() ?? "");
	}
	const text = full.replace(re, "").trim();
	return { text, thinkingText };
}
