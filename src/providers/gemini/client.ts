import type { Page } from "playwright-core";
import { pasteText } from "../../browser/dom-input.ts";
import { type DomTreeNode, domToMarkdown } from "../../browser/dom-markdown.ts";
import { loadConfig } from "../../config.ts";
import { BaseDomClient } from "../factory/base-dom-client.ts";
import type { DomClientConfig, NormalizedSendParams } from "../factory/types.ts";
import { parseCookieHeader } from "../shared/cookie-parser.ts";
import type { StreamResult } from "../types.ts";
import type { GeminiWebAuth } from "./auth.ts";
import { parseGeminiStream } from "./stream.ts";

const GEMINI_NEW_CHAT_URL = "https://gemini.google.com/app";
const POLL_INTERVAL_MS = 500;
/** Consecutive identical reads (after Stop disappears) that count as done. */
const STABLE_READS = 8;

const EDITOR_SELECTORS = [
	'[contenteditable="true"]',
	'div[role="textbox"]',
	'textarea[placeholder*="Gemini"]',
	'textarea[aria-label*="prompt"]',
	"textarea",
];

function delay(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

interface GeminiSnapshot {
	count: number;
	stopVisible: boolean;
	/** Angular loading indicators (surf-cli's generation-in-progress signal). */
	loading: boolean;
	/** Which loading selector matched (phase diagnostics), null when idle. */
	loadingSel: string | null;
	doneButtons: boolean;
	lastTree: DomTreeNode | null;
}

export class GeminiWebClient extends BaseDomClient<GeminiWebAuth> {
	readonly providerId = "gemini-web";

	protected readonly config: DomClientConfig = {
		hostKey: "gemini.google.com",
		startUrl: GEMINI_NEW_CHAT_URL,
		cookieDomain: ".google.com",
		models: [
			{ id: "gemini", name: "Gemini (active UI mode)" },
			{ id: "gemini-neon", name: "Gemini Neon" },
			{ id: "gemini-helium", name: "Gemini Helium" },
			{ id: "gemini-auto", name: "Gemini Auto" },
		],
		pollIntervalMs: POLL_INTERVAL_MS,
		// tied to the gateway route timeout so raising requestTimeoutSec
		// (e.g. 600 for heavy High-thinking reviews) also extends Gemini waits
		maxWaitMs: loadConfig().requestTimeoutSec * 1000,
		stabilityThreshold: STABLE_READS,
	};

	protected getCookies() {
		return parseCookieHeader(this.auth.cookie, this.config.cookieDomain);
	}

	protected async sendViaDom(page: Page, params: NormalizedSendParams): Promise<string> {
		const t0 = Date.now();
		const phase = (name: string, extra = "") =>
			console.log(`[GeminiPhase] ${name} +${Date.now() - t0}ms${extra ? ` ${extra}` : ""}`);
		const deadline = Date.now() + (this.config.maxWaitMs ?? 300_000);
		const throwIfAborted = () => {
			if (params.signal?.aborted) throw new Error("gemini-web request aborted");
		};

		// 1. Fresh chat for every request: navigate to the clean new-chat URL
		// (never reuse an old thread URL), so the transcript starts empty and
		// extraction cannot pick up earlier turns. Keep the account index
		// (/u/<n>/app, as surf-cli sessions do): the bare /app URL makes
		// Gemini boot twice (redirect to the indexed path after mount),
		// which destroys execution contexts mid-request. Then wait for the
		// page to be *fully* loaded/hydrated before touching the composer —
		// sending into a half-hydrated editor silently no-ops and hangs.
		const accountIdx = page.url().match(/gemini\.google\.com\/u\/(\d+)\//)?.[1];
		const newChatUrl = accountIdx
			? `https://gemini.google.com/u/${accountIdx}/app`
			: GEMINI_NEW_CHAT_URL;
		await page.goto(newChatUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
		await page.waitForLoadState("load", { timeout: 60_000 }).catch(() => {});
		// Short networkidle grace only: Gemini keeps sockets open, so the full
		// networkidle wait burned ~15s per request in phase logs. Hydration is
		// still gated properly by waitForEditor (readyState + stable polls).
		await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
		phase("nav-done", `url=${page.url()}`);

		await this.waitForEditor(page, deadline, throwIfAborted);
		phase("editor-ready");
		// UI mode from the requested model id ("gemini" = leave mode untouched).
		// Runs before the thinking-level step, which reopens the same picker.
		const modeAfter = await this.ensureMode(page, params.model);
		if (modeAfter !== null) {
			phase("mode-after", `model=${params.model} label=${modeAfter}`);
		}
		// Thinking level: config.json geminiThinkingLevel (env TFG_GEMINI_THINKING_HIGH
		// overrides). NOTE (2026-12-22 live evidence): forcing High made even a trivial
		// "Reply OK" prompt exceed the 300s gateway timeout, while the account default
		// answered in ~8s — the [GeminiPhase] logs exist to find which phase eats the
		// time in High mode (picker menu stuck? Send missed? eternal loading selector?).
		const wantHigh = loadConfig().geminiThinkingLevel === "high";
		phase("thinking-before", `label=${await this.thinkingLabel(page)} wantHigh=${wantHigh}`);
		if (wantHigh) {
			await this.ensureThinkingHigh(page);
			const menuVisible = await page
				.evaluate(
					() =>
						Array.from(document.querySelectorAll('[role="menu"]')).filter(
							(el) => (el as HTMLElement).getClientRects().length > 0,
						).length,
				)
				.catch(() => -1);
			phase("thinking-after", `label=${await this.thinkingLabel(page)} menuVisible=${menuVisible}`);
		}
		let beforeCount = 0;
		for (let attempt = 0; attempt < 20; attempt++) {
			try {
				beforeCount = await page.evaluate(() => document.querySelectorAll("model-response").length);
				break;
			} catch {
				// Navigation in flight (Gemini redirects /app to the account
				// path and to the thread URL) — retry instead of failing.
				await delay(500);
			}
		}

		// Attach files (if any) before typing, via the real file chooser.
		if (params.attachments?.length) {
			await this.uploadAttachments(page, params.attachments, deadline, throwIfAborted);
			phase("upload-done", `files=${params.attachments.length}`);
		}

		// Type into a *freshly queried* editor (handles go stale across the
		// picker/upload re-renders). Primary path mirrors surf-cli's in-page
		// protocol: focus the editor, execCommand selectAll + insertText.
		// Fall back to the shared pasteText helper only if that misses.
		if (!(await this.typePrompt(page, params.message))) {
			throw new Error("Gemini: prompt text did not reach the editor");
		}
		phase("typed", `len=${params.message.length}`);

		// 2. Submit via the visible Send button; Enter only as a fallback.
		const sentAt = Date.now();
		let resendTried = false;
		await this.clickSend(page);
		phase("sent");

		// 3. Honest completion polling (no early return on the thinking phase):
		// done = new model-response exists, no Stop button, and either the
		// finished-response buttons appeared or the text stayed stable for
		// STABLE_READS consecutive polls after generation stopped.
		let lastMarkdown = "";
		let stableReads = 0;
		let sawNewResponse = false;
		let generationStarted = false;
		let pollCount = 0;
		let lastPollLog = 0;

		while (Date.now() < deadline) {
			throwIfAborted();
			pollCount++;
			let snapshot: GeminiSnapshot | null;
			try {
				snapshot = await page.evaluate((): GeminiSnapshot | null => {
					const isVisible = (el: Element): boolean => {
						const node = el as HTMLElement;
						return (
							node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden"
						);
					};

					const serialize = (node: Node): DomTreeNode | null => {
						if (node.nodeType === Node.TEXT_NODE) {
							return { tag: "#text", text: node.textContent ?? "" };
						}
						if (node.nodeType !== Node.ELEMENT_NODE) return null;
						const el = node as Element;
						const attrs: Record<string, string> = {};
						for (const attr of Array.from(el.attributes ?? [])) {
							if (
								attr.name === "class" ||
								attr.name === "href" ||
								attr.name === "aria-label" ||
								attr.name === "data-language" ||
								attr.name === "data-lang" ||
								attr.name.startsWith("data-")
							) {
								attrs[attr.name] = attr.value;
							}
						}
						return {
							tag: el.tagName.toLowerCase(),
							attrs,
							children: Array.from(el.childNodes)
								.map(serialize)
								.filter((c) => c !== null),
						};
					};

					const responses = Array.from(document.querySelectorAll("model-response"));
					const last = responses[responses.length - 1] ?? null;
					const stopVisible = Array.from(
						document.querySelectorAll('button[aria-label*="Stop"]'),
					).some(isVisible);
					// surf-cli's in-page poll: generation in progress iff an Angular
					// loading indicator is present in the DOM.
					let loadingSel: string | null = null;
					for (const sel of ["mat-progress-bar", ".loading-indicator", "message-loading"]) {
						if (Array.from(document.querySelectorAll(sel)).some(isVisible)) {
							loadingSel = sel;
							break;
						}
					}
					const loading = loadingSel !== null;

					let doneButtons = false;
					let lastTree: DomTreeNode | null = null;
					if (last) {
						const buttons = Array.from(last.querySelectorAll("button"));
						doneButtons = buttons.some((btn) => {
							const label = `${btn.getAttribute("aria-label") ?? ""} ${btn.textContent ?? ""}`;
							return /copy|good response|bad response/i.test(label);
						});
						const content = last.querySelector("message-content") ?? last;
						lastTree = serialize(content);
					}

					return {
						count: responses.length,
						stopVisible,
						loading,
						loadingSel,
						doneButtons,
						lastTree,
					};
				});
			} catch {
				// Transient navigation (execution context destroyed): Gemini
				// reloads/redirects mid-generation. Keep polling instead of
				// failing the request with a 502.
				await delay(1000);
				continue;
			}

			if (Date.now() - lastPollLog >= 5000) {
				lastPollLog = Date.now();
				phase(
					"poll",
					`count=${pollCount} loading=${snapshot?.loading ?? "eval-failed"} stop=${snapshot?.stopVisible ?? "?"} mdLen=${lastMarkdown.length} stable=${stableReads} activeLoadingSel=${snapshot?.loadingSel ?? "none"} responses=${snapshot?.count ?? "?"}`,
				);
			}
			if (snapshot && (snapshot.stopVisible || snapshot.loading || snapshot.count > beforeCount)) {
				generationStarted = true;
			}
			// If generation never started (send click landed before hydration),
			// re-click Send once while the prompt is still in the editor.
			if (snapshot && !resendTried && !generationStarted && Date.now() - sentAt > 12_000) {
				resendTried = true;
				if (await this.editorContains(page, params.message)) {
					console.warn("[GeminiWebClient] generation did not start in 12s, re-clicking Send");
					await this.clickSend(page);
				}
			}
			if (snapshot && snapshot.count > beforeCount) {
				sawNewResponse = true;
				const markdown = snapshot.lastTree ? domToMarkdown(snapshot.lastTree) : "";
				if (markdown) {
					if (markdown === lastMarkdown) stableReads++;
					else {
						lastMarkdown = markdown;
						stableReads = 0;
					}
				}
				// surf-cli completion rule: no loading indicators + text present.
				// Deliberately NOT gated on the Stop button: after generation
				// finishes the composer Stop button lingers in the DOM with
				// layout rects (observed live), so requiring it to disappear
				// hangs the poll until deadline despite the answer being there.
				// Also NOT gated on doneButtons: the code-block header's Copy
				// button appears while code is still streaming, and exiting
				// then truncates code answers. Require text stability instead.
				if (lastMarkdown && !snapshot.loading && stableReads >= STABLE_READS) {
					phase("done", `mdLen=${lastMarkdown.length} polls=${pollCount}`);
					break;
				}
			}
			await delay(POLL_INTERVAL_MS);
		}

		// 4. Anti-echo extraction guards: an empty/echo "answer" is an error,
		// never a fake HTTP 200.
		const text = lastMarkdown.trim();
		if (!text) {
			throw new Error(
				sawNewResponse
					? "Gemini: model response was empty after generation finished"
					: "Gemini: no model response detected (timeout or not logged in)",
			);
		}
		if (text.startsWith("You said")) {
			throw new Error("Gemini: extracted text is a prompt echo (starts with 'You said')");
		}
		if (text === params.message.trim()) {
			throw new Error("Gemini: extracted text equals the prompt (echo)");
		}
		return text;
	}

	/**
	 * Ensure the composer's thinking level is High (the account default is
	 * Low). The picker button advertises the current state in its aria-label
	 * ("Open mode picker, currently Neon High"), so this is a no-op once set.
	 * Best-effort: any failure is logged and the request proceeds.
	 */
	/** Current mode-picker aria-label (advertises model + thinking level), for phase logs. */
	private async thinkingLabel(page: Page): Promise<string> {
		try {
			const picker = page.locator('button[aria-label*="mode picker" i]').first();
			if ((await picker.count()) === 0) return "no-picker";
			return (await picker.getAttribute("aria-label")) ?? "no-label";
		} catch {
			return "unavailable";
		}
	}

	/**
	 * Best-effort: switch the picker mode (Neon/Helium/Auto) for the explicit
	 * mode model ids (gemini-neon/-helium/-auto). Plain "gemini" leaves the
	 * account's active UI mode untouched. Returns the picker aria-label after
	 * the attempt, or null when the model id carries no mode. Never throws.
	 */
	private async ensureMode(page: Page, modelId: string): Promise<string | null> {
		const modeByModel: Record<string, string> = {
			"gemini-neon": "Neon",
			"gemini-helium": "Helium",
			"gemini-auto": "Auto",
		};
		const mode = modeByModel[modelId];
		if (!mode) return null;
		try {
			const picker = page.locator('button[aria-label*="mode picker" i]').first();
			if ((await picker.count()) === 0) return "no-picker";
			const label = (await picker.getAttribute("aria-label")) ?? "";
			if (!label.includes(mode)) {
				await picker.click({ timeout: 10_000 });
				const item = page.locator(`[role="menuitemradio"]:has-text("${mode}")`).first();
				await item.waitFor({ state: "visible", timeout: 10_000 });
				await item.click({ timeout: 10_000 });
				await page.waitForTimeout(800);
				await page.keyboard.press("Escape").catch(() => {});
				await page.waitForTimeout(300);
			}
			return (await picker.getAttribute("aria-label")) ?? label;
		} catch (err) {
			console.warn(`[GeminiWebClient] could not set mode ${mode}: ${String(err)}`);
			await page.keyboard.press("Escape").catch(() => {});
			return this.thinkingLabel(page);
		}
	}

	private async ensureThinkingHigh(page: Page): Promise<void> {
		try {
			const picker = page.locator('button[aria-label*="mode picker" i]').first();
			if ((await picker.count()) === 0) return;
			const label = (await picker.getAttribute("aria-label")) ?? "";
			if (label.includes("High")) return;

			await picker.click({ timeout: 10_000 });
			const thinkingItem = page.locator('[role="menuitem"]:has-text("Thinking level")').first();
			await thinkingItem.waitFor({ state: "visible", timeout: 10_000 });
			await thinkingItem
				.click({ timeout: 5_000 })
				.catch(() => thinkingItem.hover({ timeout: 5_000 }));
			const highItem = page.locator('[role="menuitemradio"]:has-text("High")').first();
			await highItem.waitFor({ state: "visible", timeout: 10_000 });
			await highItem.click({ timeout: 10_000 });
			await page.waitForTimeout(800);
			// Phase logs showed the picker menu still open afterwards
			// (menuVisible=1) — close it so it cannot overlay the composer.
			await page.keyboard.press("Escape").catch(() => {});
			await page.waitForTimeout(300);
			console.log("[GeminiWebClient] thinking level set to High");
		} catch (err) {
			console.warn(`[GeminiWebClient] could not set thinking level High: ${String(err)}`);
			await page.keyboard.press("Escape").catch(() => {});
		}
	}

	/** Re-query a visible editor handle (handles go stale across re-renders). */
	private async freshEditor(page: Page): Promise<import("playwright-core").ElementHandle | null> {
		for (const sel of EDITOR_SELECTORS) {
			try {
				const handle = await page.$(sel);
				if (handle && (await handle.isVisible().catch(() => false))) return handle;
			} catch {}
		}
		return null;
	}

	private async pageLoading(page: Page): Promise<boolean> {
		return page
			.evaluate(() => {
				const els = document.querySelectorAll(
					"mat-progress-bar, .loading-indicator, message-loading",
				);
				return Array.from(els).some((el) => (el as HTMLElement).getClientRects().length > 0);
			})
			.catch(() => true);
	}

	/**
	 * Wait until the composer is genuinely usable: visible editor,
	 * readyState complete, no loading indicators — seen stable for 3
	 * consecutive polls (surf-cli waits out the full app boot the same way;
	 * a merely-present editor is not hydrated yet).
	 */
	private async waitForEditor(
		page: Page,
		deadline: number,
		throwIfAborted: () => void,
	): Promise<import("playwright-core").ElementHandle> {
		let stableSeen = 0;
		while (Date.now() < deadline) {
			throwIfAborted();
			const handle = await this.freshEditor(page);
			if (handle) {
				const ready = await page
					.evaluate(() => document.readyState === "complete")
					.catch(() => false);
				if (ready && !(await this.pageLoading(page))) {
					stableSeen++;
					if (stableSeen >= 3) {
						await delay(1000);
						return handle;
					}
				} else {
					stableSeen = 0;
				}
			} else {
				stableSeen = 0;
			}
			await delay(500);
		}
		throw new Error("Gemini: could not find a visible chat editor");
	}

	/**
	 * Type the prompt surf-cli style: fresh editor, focus, selectAll +
	 * execCommand insertText (twice-verified), pasteText helper as fallback.
	 */
	private async typePrompt(page: Page, message: string): Promise<boolean> {
		for (let attempt = 0; attempt < 2; attempt++) {
			const editor = await this.freshEditor(page);
			if (!editor) continue;
			await editor
				.evaluate((el: Element, text: string) => {
					const node = el as HTMLElement;
					node.focus();
					try {
						document.execCommand("selectAll", false, undefined);
						return document.execCommand("insertText", false, text);
					} catch {
						return false;
					}
				}, message)
				.catch(() => false);
			if (await this.editorContains(page, message)) return true;
			await editor.click().catch(() => {});
			await pasteText(page, message, editor).catch(() => {});
			if (await this.editorContains(page, message)) return true;
		}
		return false;
	}

	private async editorContains(page: Page, message: string): Promise<boolean> {
		const probe = message.trim().slice(0, 40);
		if (!probe) return true;
		try {
			return await page.evaluate((needle: string) => {
				const editor =
					document.querySelector('[contenteditable="true"]') ??
					document.querySelector('div[role="textbox"]') ??
					document.querySelector("textarea");
				if (!editor) return false;
				const text =
					(editor as HTMLTextAreaElement).value ??
					(editor as HTMLElement).textContent ??
					editor.textContent ??
					"";
				return text.includes(needle);
			}, probe);
		} catch {
			return false;
		}
	}

	private async clickSend(page: Page): Promise<void> {
		// surf-cli in-page protocol: click the Send button from page JS.
		const clickedInPage = await page
			.evaluate(() => {
				const btn =
					document.querySelector('button[aria-label="Send message"]') ??
					document.querySelector('button[aria-label*="Send"]');
				if (!btn) return false;
				(btn as HTMLButtonElement).click();
				return true;
			})
			.catch(() => false);
		if (clickedInPage) return;
		const sendButton = page.locator('button[aria-label*="Send"]').first();
		try {
			await sendButton.waitFor({ state: "visible", timeout: 5_000 });
			await sendButton.click({ timeout: 5_000 });
			return;
		} catch {
			await page.keyboard.press("Enter");
		}
	}

	/** Attach files through the composer "Upload & tools" -> "Upload files" menu. */
	private async uploadAttachments(
		page: Page,
		attachments: NonNullable<NormalizedSendParams["attachments"]>,
		deadline: number,
		throwIfAborted: () => void,
	): Promise<void> {
		const uploadButton = page.locator('button[aria-label*="Upload"]').first();
		await uploadButton.waitFor({ state: "visible", timeout: 15_000 });
		await uploadButton.click();
		await page.waitForTimeout(500);

		// The composer menu can leave a hidden duplicate menuitem in the DOM;
		// strict-mode locators then time out on the invisible first match.
		const menuItem = page
			.locator('[role="menuitem"]:has-text("Upload files")')
			.filter({ visible: true })
			.first();
		await menuItem.waitFor({ state: "visible", timeout: 10_000 });
		const [fileChooser] = await Promise.all([
			page.waitForEvent("filechooser", { timeout: 15_000 }),
			menuItem.click(),
		]);
		await fileChooser.setFiles(attachments.map((a) => a.path));

		// Wait until every file chip shows up in the composer.
		for (const att of attachments) {
			const chipDeadline = Math.min(deadline, Date.now() + 30_000);
			let attached = false;
			while (Date.now() < chipDeadline) {
				throwIfAborted();
				attached = await page.evaluate(
					(needles: string[]) => {
						const bodyText = document.body.textContent ?? "";
						if (needles.some((n) => n && bodyText.includes(n))) return true;
						// Chip close buttons read e.g. "close AGENTS" (stem only, no
						// extension) — match against the stem too.
						const labels = Array.from(
							document.querySelectorAll('button[aria-label*="close" i]'),
						).map((btn) => (btn.getAttribute("aria-label") ?? "").toLowerCase());
						return needles.some(
							(n) => n && labels.some((label) => label.includes(n.toLowerCase())),
						);
					},
					[att.name, att.name.replace(/\.[^.]+$/, "")],
				);
				if (attached) break;
				await delay(500);
			}
			if (!attached) {
				throw new Error(`Gemini: attachment "${att.name}" did not appear in the editor`);
			}
		}
	}

	protected override formatSsePayload(text: string): string {
		return `data: ${JSON.stringify({ text })}\n`;
	}

	protected parseStreamImpl(
		body: ReadableStream<Uint8Array>,
		onDelta?: (delta: string) => void,
	): Promise<StreamResult> {
		return parseGeminiStream(body, onDelta);
	}
}
