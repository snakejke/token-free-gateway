import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { pasteText } from "../../browser/dom-input.ts";
import { BrowserManager } from "../../browser/manager.ts";
import { loadConfig } from "../../config.ts";
import { BaseApiClient } from "../factory/base-api-client.ts";
import type { ApiClientConfig, NormalizedSendParams } from "../factory/types.ts";
import { parseCookieHeader } from "../shared/cookie-parser.ts";
import { throwIfSessionExpired } from "../shared/error-guard.ts";
import type { EvalResult } from "../shared/eval-helpers.ts";
import { textToStream } from "../shared/stream-helpers.ts";
import type { StreamResult } from "../types.ts";
import { withTimeout } from "../types.ts";
import type { ChatGPTWebAuth } from "./auth.ts";
import { parseChatGPTStream } from "./stream.ts";
import {
	parseThinkCandidates,
	pickThinkModelSlug,
	resolveBaseBackendModel,
} from "./think-model.ts";

const SEND_TIMEOUT_MS = 120_000;
const MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
/** How long a successful /backend-api/models result is cached. */
const THINK_MODEL_CACHE_OK_MS = 10 * 60_000;
/** How long a failed discovery is cached before it is retried. */
const THINK_MODEL_CACHE_MISS_MS = 60_000;

export class ChatGPTWebClient extends BaseApiClient<ChatGPTWebAuth> {
	readonly providerId = "chatgpt-web";

	protected readonly config: ApiClientConfig = {
		hostKey: "chatgpt.com",
		startUrl: "https://chatgpt.com/",
		cookieDomain: ".chatgpt.com",
		defaultModel: "chatgpt-auto",
		models: [
			{ id: "chatgpt-auto", name: "ChatGPT Auto" },
			{ id: "chatgpt-think", name: "ChatGPT Think" },
		],
	};

	private accessToken: string;
	private cookie: string;
	private conversationId: string | undefined;
	private parentMessageId: string | undefined;
	/** Cached /backend-api/models slugs (null = discovery failed). */
	private modelSlugsCache: { slugs: string[] | null; expiresAt: number } | null = null;

	constructor(auth: ChatGPTWebAuth) {
		super(auth);
		this.accessToken = auth.accessToken;
		this.cookie = auth.cookie || `__Secure-next-auth.session-token=${auth.accessToken}`;
	}

	protected getCookies() {
		return parseCookieHeader(this.cookie.trim(), this.config.cookieDomain);
	}

	/** Custom page bootstrapping: wait for oaistatic scripts. */
	protected override async getPage(): Promise<Page> {
		if (this.page) {
			try {
				await this.page.evaluate(() => document.readyState);
				return this.page;
			} catch {
				this.page = null;
			}
		}
		const bm = BrowserManager.getInstance();
		console.log("[ChatGPT Web] Connecting via BrowserManager...");
		this.page = await bm.getPage(this.config.hostKey, this.config.startUrl);
		console.log(`[ChatGPT Web] Using page: ${this.page.url()}`);
		await this.ensureChatGptPageReady();
		console.log("[ChatGPT Web] Connected to Chrome successfully");
		const cookies = this.getCookies();
		if (cookies.length > 0) await bm.addCookies(cookies);
		return this.page;
	}

	private async ensureChatGptPageReady() {
		if (!this.page) return;
		if (!this.page.url().includes("chatgpt.com")) {
			await this.page.goto("https://chatgpt.com/", { waitUntil: "load" });
		}
		try {
			await this.page.waitForFunction(
				() => {
					const scripts = Array.from(document.scripts);
					return scripts.some((s) => s.src?.includes("oaistatic.com") && s.src?.endsWith(".js"));
				},
				{ timeout: 15000 },
			);
		} catch {
			console.warn("[ChatGPT Web] oaistatic script not found in 15s, continuing anyway");
		}
		await new Promise((r) => setTimeout(r, 2000));
	}

	/**
	 * Fetch the model slugs this account can use from
	 * `chatgpt.com/backend-api/models` (cached: 10 min on success,
	 * 60 s on failure). Returns null when discovery fails so callers
	 * can fall back to "auto".
	 */
	private async discoverBackendModels(page: Page): Promise<string[] | null> {
		if (this.modelSlugsCache && Date.now() < this.modelSlugsCache.expiresAt) {
			return this.modelSlugsCache.slugs;
		}
		let slugs: string[] | null = null;
		let failStatus = 0;
		try {
			const res = (await withTimeout(
				page.evaluate(async () => {
					const fetchModels = (token: string) =>
						fetch("https://chatgpt.com/backend-api/models", {
							headers: {
								Accept: "application/json",
								...(token ? { Authorization: `Bearer ${token}` } : {}),
							},
							credentials: "include",
						});
					try {
						// Use a fresh session token (same pattern as the conversation
						// POST): a stale stored Bearer is rejected with a hard 401,
						// while cookies alone are accepted.
						let token = "";
						try {
							const s = await fetch("https://chatgpt.com/api/auth/session", {
								credentials: "include",
							});
							if (s.ok) {
								const session = (await s.json()) as { accessToken?: string };
								token = session?.accessToken ?? "";
							}
						} catch {
							/* fall through to cookie-only */
						}
						let r = await fetchModels(token);
						if ((r.status === 401 || r.status === 403) && token) {
							r = await fetchModels(""); // retry cookie-only
						}
						if (!r.ok) return { ok: false as const, status: r.status };
						const data = (await r.json()) as { models?: unknown; data?: unknown };
						const raw = Array.isArray(data?.models)
							? data.models
							: Array.isArray(data?.data)
								? data.data
								: [];
						const found = raw
							.map((m: unknown) =>
								typeof m === "string"
									? m
									: typeof m === "object" && m !== null
										? ((m as { slug?: unknown }).slug ?? (m as { id?: unknown }).id)
										: undefined,
							)
							.filter((s): s is string => typeof s === "string" && !!s.trim());
						return { ok: true as const, slugs: found };
					} catch {
						return { ok: false as const, status: 0 };
					}
				}),
				MODEL_DISCOVERY_TIMEOUT_MS,
				"ChatGPT model discovery",
			)) as { ok: true; slugs: string[] } | { ok: false; status: number };
			if (res.ok) {
				slugs = res.slugs;
			} else {
				failStatus = res.status;
			}
		} catch (err) {
			failStatus = 0;
			console.warn(
				`[ChatGPT Web] Model discovery error: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		this.modelSlugsCache = {
			slugs,
			expiresAt: Date.now() + (slugs ? THINK_MODEL_CACHE_OK_MS : THINK_MODEL_CACHE_MISS_MS),
		};
		if (!slugs) {
			console.warn(
				`[ChatGPT Web] Model discovery failed (status ${failStatus}); think model will use "auto"`,
			);
		}
		return slugs;
	}

	/**
	 * Resolve the backend model slug for `chatgpt-think`.
	 *
	 * Order: configured candidates (`TFG_CHATGPT_THINK_MODEL` /
	 * `chatgptThinkModel` in config.json) → the best think-able model the
	 * account actually has (discovered above) → null, meaning the caller
	 * sends "auto" + thinking flags (what the ChatGPT web UI does, and the
	 * only thing free-tier plans reliably accept).
	 */
	private async resolveThinkBackendModel(page: Page): Promise<string | null> {
		const configured = parseThinkCandidates(loadConfig().chatgptThinkModel);
		const slugs = await this.discoverBackendModels(page);
		if (slugs) {
			const picked = pickThinkModelSlug(slugs, configured.length > 0 ? configured : undefined);
			if (!picked && configured.length > 0) {
				console.warn(
					`[ChatGPT Web] Configured think model(s) [${configured.join(", ")}] not available on this account; using "auto"`,
				);
			}
			return picked;
		}
		// Discovery unavailable: trust an explicit configuration, else "auto".
		return configured[0] ?? null;
	}

	/**
	 * Whether a failed/empty response for a dedicated think model slug
	 * should be retried with "auto". Restricted plans reject reasoning
	 * slugs with `usage_limit` → empty/null output (see resolveThinkBackendModel).
	 */
	private shouldFallbackToAuto(result: EvalResult & { sentinelError?: string }): boolean {
		// Auth problems are not model problems — do not double the request.
		if (!result.ok) return result.status !== 401;
		return result.data.includes("usage_limit") || !result.data.includes('"parts"');
	}

	protected async callApi(page: Page, params: NormalizedSendParams): Promise<EvalResult> {
		const convId = this.conversationId ?? "new";
		const parentId = this.parentMessageId ?? randomUUID();
		const messageId = randomUUID();
		const isThinkModel = params.model.toLowerCase().includes("think");
		const baseModel = resolveBaseBackendModel(params.model);
		// `chatgpt-think` switches to a real reasoning model when the account
		// has one; otherwise it degrades to "auto" + thinking flags below.
		const thinkSlug = isThinkModel ? await this.resolveThinkBackendModel(page) : null;
		const backendModel = thinkSlug ?? baseModel;
		console.log(
			`[ChatGPT Web] Sending message, Conversation ID: ${convId}, Model: ${params.model} -> backend: ${backendModel}${isThinkModel ? " (think)" : ""}`,
		);

		const body: Record<string, unknown> = {
			action: "next",
			messages: [
				{
					id: messageId,
					author: { role: "user" },
					content: { content_type: "text", parts: [params.message] },
				},
			],
			parent_message_id: parentId,
			model: backendModel,
			timezone_offset_min: new Date().getTimezoneOffset(),
			conversation_id: convId === "new" ? undefined : convId,
			history_and_training_disabled: false,
			conversation_mode: { kind: "primary_assistant", plugin_ids: null },
			force_paragen: false,
			force_paragen_model_slug: "",
			force_rate_limit: false,
			reset_rate_limits: false,
			force_use_sse: true,
		};

		// Enable reasoning hints for chatgpt-think. When a dedicated think-able
		// model slug was resolved above it is sent as `model`; the flags below
		// keep the reasoning experience working for the "auto" fallback too
		// (this is what the ChatGPT web UI does). Do NOT set force_paragen /
		// force_paragen_model_slug: the backend rejects those fields with a
		// 500 ("Something went wrong").
		if (isThinkModel) {
			(body as Record<string, unknown>).reasoning_effort = "medium";
			(body as Record<string, unknown>).thinking_enabled = true;
		}
		const pageUrl = page.url();

		// Post the conversation; if a dedicated think model is rejected or
		// returns empty output (e.g. free-tier `usage_limit`), retry once
		// with "auto" so the request still succeeds.
		let result = await this.postConversation(page, body, pageUrl);
		if (isThinkModel && backendModel !== "auto" && this.shouldFallbackToAuto(result)) {
			console.warn(
				`[ChatGPT Web] Think model "${backendModel}" unavailable (${result.ok ? "empty output" : `HTTP ${result.status}`}), retrying with "auto"`,
			);
			body.model = "auto";
			result = await this.postConversation(page, body, pageUrl);
		}
		return result;
	}

	/** POST /backend-api/conversation inside the browser page (with sentinel warmup). */
	private async postConversation(
		page: Page,
		body: Record<string, unknown>,
		pageUrl: string,
	): Promise<EvalResult & { sentinelError?: string }> {
		return (await withTimeout(
			page.evaluate(
				async ({ body: reqBody, pageUrl: refUrl }) => {
					const baseHeaders = (accessToken: string | undefined, deviceId: string) => ({
						"Content-Type": "application/json",
						Accept: "text/event-stream",
						"oai-device-id": deviceId,
						"oai-language": "en-US",
						Referer: refUrl || "https://chatgpt.com/",
						"sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
						"sec-ch-ua-mobile": "?0",
						"sec-ch-ua-platform": '"macOS"',
						...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
					});
					async function warmupSentinel(accessToken: string | undefined, deviceId: string) {
						const h = baseHeaders(accessToken, deviceId);
						await fetch("https://chatgpt.com/backend-api/conversation/init", {
							method: "POST",
							headers: h,
							body: "{}",
							credentials: "include",
						}).catch(() => {});
						await fetch("https://chatgpt.com/backend-api/sentinel/chat-requirements/prepare", {
							method: "POST",
							headers: h,
							body: "{}",
							credentials: "include",
						}).catch(() => {});
						await fetch("https://chatgpt.com/backend-api/sentinel/chat-requirements/finalize", {
							method: "POST",
							headers: h,
							body: "{}",
							credentials: "include",
						}).catch(() => {});
					}
					async function getSession() {
						const r = await fetch("https://chatgpt.com/api/auth/session", {
							credentials: "include",
						});
						return r.ok ? r.json() : null;
					}
					async function tryFetchWithSentinel(accessToken: string | undefined, deviceId: string) {
						await warmupSentinel(accessToken, deviceId);
						const scripts = Array.from(document.scripts);
						const assetSrc = scripts
							.map((s) => s.src)
							.find((s) => s?.includes("oaistatic.com") && s.endsWith(".js"));
						const assetUrl = assetSrc || "https://cdn.oaistatic.com/assets/i5bamk05qmvsi6c3.js";
						try {
							const g = await import(/* @vite-ignore */ assetUrl);
							if (typeof g.bk !== "function" || typeof g.fX !== "function")
								return { error: `Sentinel asset missing bk/fX (asset: ${assetUrl})` };
							const z = await g.bk();
							const turnstileKey = z?.turnstile?.bx ?? z?.turnstile?.dx;
							if (!turnstileKey) return { error: "Sentinel chat-requirements missing turnstile" };
							const r = await g.bi(turnstileKey);
							let arkose: unknown = null;
							try {
								arkose = await g.bl?.getEnforcementToken?.(z);
							} catch {
								/* Arkose may fail */
							}
							let p: unknown = null;
							try {
								p = await g.bm?.getEnforcementToken?.(z);
							} catch {
								/* Proof token may fail */
							}
							const extraHeaders = await g.fX(z, arkose, r, p, null);
							const headers: Record<string, string> = {
								...baseHeaders(accessToken, deviceId),
								...(typeof extraHeaders === "object" ? extraHeaders : {}),
							};
							const res = await fetch("https://chatgpt.com/backend-api/conversation", {
								method: "POST",
								headers,
								body: JSON.stringify(reqBody),
								credentials: "include",
							});
							return { res };
						} catch (e: unknown) {
							return {
								error: `Sentinel token failed: ${e instanceof Error ? e.message : String(e)}`,
							};
						}
					}
					const session = await getSession();
					const accessToken = session?.accessToken as string | undefined;
					const deviceId =
						(session as { oaiDeviceId?: string })?.oaiDeviceId ??
						globalThis.crypto?.randomUUID?.() ??
						Math.random().toString(36).slice(2);
					const sentinelResult = await tryFetchWithSentinel(accessToken, deviceId);
					const res =
						sentinelResult.res ??
						(await fetch("https://chatgpt.com/backend-api/conversation", {
							method: "POST",
							headers: baseHeaders(accessToken, deviceId),
							body: JSON.stringify(reqBody),
							credentials: "include",
						}));
					const sentinelError = "error" in sentinelResult ? sentinelResult.error : undefined;
					if (!res.ok) {
						const errorText = await res.text();
						return { ok: false, status: res.status, error: errorText, sentinelError };
					}
					const reader = res.body?.getReader();
					if (!reader) return { ok: false, status: 500, error: "No response body", sentinelError };
					const decoder = new TextDecoder();
					let fullText = "";
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						fullText += decoder.decode(value, { stream: true });
					}
					return { ok: true, data: fullText };
				},
				{ body, pageUrl },
			),
			SEND_TIMEOUT_MS,
			"ChatGPT request",
		)) as EvalResult & { sentinelError?: string };
	}

	/**
	 * Override sendMessage for custom error handling:
	 * - 403 → DOM fallback
	 * - 401 → SessionExpiredError
	 * - sentinelError hint
	 */
	override async sendMessage(params: {
		message: string;
		model?: string;
		signal?: AbortSignal;
	}): Promise<ReadableStream<Uint8Array>> {
		const page = await this.getPage();
		const normalized: NormalizedSendParams = {
			message: params.message,
			model: params.model || this.config.defaultModel,
			signal: params.signal,
		};
		const responseData = (await this.callApi(page, normalized)) as EvalResult & {
			sentinelError?: string;
		};
		if (!responseData.ok) {
			if (responseData.status === 403) {
				console.log("[ChatGPT Web] 403 from API, falling back to DOM simulation");
				return this.chatCompletionsViaDOM({ message: params.message, signal: params.signal });
			}
			throwIfSessionExpired(
				this.providerId,
				responseData.status,
				"ChatGPT authentication failed. Re-run webauth to refresh the session.",
			);
			const sentinelHint = responseData.sentinelError
				? ` Sentinel: ${responseData.sentinelError}`
				: " If 403 persists, check oaistatic export names in the chatgpt.com console.";
			throw new Error(
				`ChatGPT API error ${responseData.status}: ${responseData.error?.slice(0, 200) || ""}${sentinelHint}`,
			);
		}
		console.log(`[ChatGPT Web] Response length: ${responseData.data?.length || 0} bytes`);
		return textToStream(responseData.data ?? "");
	}

	override async parseStream(
		body: ReadableStream<Uint8Array>,
		onDelta?: (delta: string) => void,
	): Promise<StreamResult> {
		return parseChatGPTStream(body, onDelta, (meta) => {
			if (meta.conversationId) this.conversationId = meta.conversationId;
			if (meta.parentMessageId) this.parentMessageId = meta.parentMessageId;
		});
	}

	protected parseStreamImpl(
		body: ReadableStream<Uint8Array>,
		onDelta?: (delta: string) => void,
	): Promise<StreamResult> {
		return this.parseStream(body, onDelta);
	}

	async checkSession(): Promise<{ valid: boolean; reason?: string }> {
		try {
			const page = await this.getPage();
			const result = await page.evaluate(async () => {
				const r = await fetch("https://chatgpt.com/api/auth/session", { credentials: "include" });
				if (!r.ok) return { status: r.status, hasToken: false };
				const data = (await r.json()) as { accessToken?: string };
				return { status: r.status, hasToken: !!data.accessToken };
			});
			if (result.hasToken) return { valid: true };
			return { valid: false, reason: `ChatGPT session returned ${result.status}, no access token` };
		} catch (err) {
			return { valid: false, reason: err instanceof Error ? err.message : String(err) };
		}
	}

	private async chatCompletionsViaDOM(params: {
		message: string;
		signal?: AbortSignal;
	}): Promise<ReadableStream<Uint8Array>> {
		const page = await this.getPage();
		const inputSelectors = [
			"#prompt-textarea",
			"textarea[placeholder]",
			"textarea",
			'[contenteditable="true"]',
		];
		let inputHandle = null;
		for (const sel of inputSelectors) {
			inputHandle = await page.$(sel);
			if (inputHandle) break;
		}
		if (!inputHandle) throw new Error("ChatGPT DOM simulation failed: input not found");
		await inputHandle.click();
		await page.waitForTimeout(300);
		await pasteText(page, params.message, inputHandle);
		await page.waitForTimeout(300);
		await page.keyboard.press("Enter");
		console.log("[ChatGPT Web] DOM: pasted message and pressed Enter");
		const maxWaitMs = 90000;
		const pollIntervalMs = 2000;
		let lastText = "";
		let stableCount = 0;
		for (let elapsed = 0; elapsed < maxWaitMs; elapsed += pollIntervalMs) {
			if (params.signal?.aborted) throw new Error("ChatGPT request cancelled");
			await new Promise((r) => setTimeout(r, pollIntervalMs));
			const result = await page.evaluate(() => {
				const clean = (t: string) => t.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
				const els = document.querySelectorAll(
					'div[data-message-author-role="assistant"], .agent-turn [data-message-author-role="assistant"], [class*="markdown"], [class*="assistant"]',
				);
				const last = els.length > 0 ? els[els.length - 1] : null;
				const text = last ? clean(last.textContent ?? "") : "";
				const stopBtn = document.querySelector('button.bg-black .icon-lg, [aria-label*="Stop"]');
				return { text, isStreaming: !!stopBtn };
			});
			if (result.text && result.text !== lastText) {
				lastText = result.text;
				stableCount = 0;
			} else if (result.text) {
				stableCount++;
				if (!result.isStreaming && stableCount >= 2) break;
			}
		}
		if (!lastText)
			throw new Error(
				"ChatGPT DOM simulation: no assistant reply detected. Ensure chatgpt.com is open, logged in, and the input is visible.",
			);
		const fakeSse = `data: ${JSON.stringify({ message: { id: "dom-fallback", content: { parts: [lastText] } } })}\n\ndata: [DONE]\n\n`;
		return textToStream(fakeSse);
	}
}
