/**
 * Shared <think>/<tool_call> tag state machine for SSE text streams
 * (qwen, qwen-cn, xiaomimo). Extracted verbatim from qwen/stream.ts.
 */

export class TagAccumulator {
	private currentMode: "text" | "thinking" | "tool_call" = "text";
	private tagBuffer = "";
	text = "";
	thinkingText = "";

	private emit(mode: "text" | "thinking" | "toolcall", delta: string) {
		if (delta === "" && mode !== "toolcall") {
			return;
		}
		if (mode === "thinking") {
			this.thinkingText += delta;
		} else {
			this.text += delta;
		}
	}

	pushDelta(delta: string, forceType?: "text" | "thinking") {
		if (!delta) {
			return;
		}
		if (forceType === "thinking") {
			this.emit("thinking", delta);
			return;
		}
		this.tagBuffer += delta;

		const checkTags = () => {
			const thinkStart = this.tagBuffer.match(/<think\b[^<>]*>/i);
			const thinkEnd = this.tagBuffer.match(/<\/think\b[^<>]*>/i);
			const toolCallStart = this.tagBuffer.match(
				/<tool_call\s*(?:id=['"]?([^'"]+)['"]?\s*)?name=['"]?([^'"]+)['"]?\s*>/i,
			);
			const toolCallEnd = this.tagBuffer.match(/<\/tool_call\s*>/i);

			const indices = [
				{
					type: "think_start" as const,
					idx: thinkStart?.index ?? -1,
					len: thinkStart?.[0].length ?? 0,
				},
				{ type: "think_end" as const, idx: thinkEnd?.index ?? -1, len: thinkEnd?.[0].length ?? 0 },
				{
					type: "tool_start" as const,
					idx: toolCallStart?.index ?? -1,
					len: toolCallStart?.[0].length ?? 0,
				},
				{
					type: "tool_end" as const,
					idx: toolCallEnd?.index ?? -1,
					len: toolCallEnd?.[0].length ?? 0,
				},
			]
				.filter((t) => t.idx !== -1)
				.toSorted((a, b) => a.idx - b.idx);

			if (indices.length > 0) {
				const first = indices[0];
				if (!first) return;
				const before = this.tagBuffer.slice(0, first.idx);
				if (before) {
					if (this.currentMode === "thinking") {
						this.emit("thinking", before);
					} else if (this.currentMode === "tool_call") {
						this.emit("toolcall", before);
					} else {
						this.emit("text", before);
					}
				}

				if (first.type === "think_start") {
					this.currentMode = "thinking";
				} else if (first.type === "think_end") {
					this.currentMode = "text";
				} else if (first.type === "tool_start") {
					this.currentMode = "tool_call";
					this.emit("toolcall", "");
				} else if (first.type === "tool_end") {
					this.currentMode = "text";
				}
				this.tagBuffer = this.tagBuffer.slice(first.idx + first.len);
				checkTags();
			} else {
				const lastAngle = this.tagBuffer.lastIndexOf("<");
				if (lastAngle === -1) {
					const mode =
						this.currentMode === "thinking"
							? "thinking"
							: this.currentMode === "tool_call"
								? "toolcall"
								: "text";
					this.emit(mode, this.tagBuffer);
					this.tagBuffer = "";
				} else if (lastAngle > 0) {
					const safe = this.tagBuffer.slice(0, lastAngle);
					const mode =
						this.currentMode === "thinking"
							? "thinking"
							: this.currentMode === "tool_call"
								? "toolcall"
								: "text";
					this.emit(mode, safe);
					this.tagBuffer = this.tagBuffer.slice(lastAngle);
				}
			}
		};
		checkTags();
	}

	flush() {
		if (!this.tagBuffer) {
			return;
		}
		const mode =
			this.currentMode === "thinking"
				? "thinking"
				: this.currentMode === "tool_call"
					? "toolcall"
					: "text";
		this.emit(mode, this.tagBuffer);
		this.tagBuffer = "";
	}
}
