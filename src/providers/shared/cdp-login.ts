/**
 * Shared skeleton for provider login flows (webauth via Chrome CDP):
 * resolve the debug WebSocket URL, connect, and open/reuse the provider tab.
 * Provider-specific capture logic (which cookies/tokens prove login) stays
 * in each provider's auth.ts.
 */

import { type BrowserContext, chromium, type Page } from "playwright-core";
import {
	getChromeWebSocketUrl,
	getDefaultCdpUrl,
	getHeadersWithAuth,
} from "../../browser/cdp-helpers.ts";
import { reuseExistingTab } from "./tab-reuse.ts";

export type ProgressFn = (msg: string) => void;

/** Join Playwright cookies into a `Cookie:` header value. */
export function cookieHeader(cookies: readonly { name: string; value: string }[]): string {
	return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

/**
 * Connect to the running debug Chrome and return its default context.
 * Retries the WebSocket URL lookup so a just-started Chrome has time to boot.
 */
export async function connectDebugChrome(
	onProgress: ProgressFn,
	opts: { connectTimeoutMs?: number; newContextIfMissing?: boolean } = {},
): Promise<BrowserContext> {
	const cdpUrl = getDefaultCdpUrl();
	onProgress(`Connecting to Chrome at ${cdpUrl}...`);

	let wsUrl: string | null = null;
	for (let i = 0; i < 10; i++) {
		wsUrl = await getChromeWebSocketUrl(cdpUrl, 2000);
		if (wsUrl) break;
		await new Promise((r) => setTimeout(r, 500));
	}
	if (!wsUrl) {
		throw new Error(
			`Failed to connect to Chrome at ${cdpUrl}. Make sure Chrome is running in debug mode.`,
		);
	}

	onProgress("Connecting to browser...");
	const browser = await chromium.connectOverCDP(wsUrl, {
		headers: getHeadersWithAuth(wsUrl),
		...(opts.connectTimeoutMs !== undefined ? { timeout: opts.connectTimeoutMs } : {}),
	});
	const context =
		browser.contexts()[0] ?? (opts.newContextIfMissing ? await browser.newContext() : undefined);
	if (!context) throw new Error("No browser context available");
	return context;
}

export interface ProviderTabOptions {
	/** Hosts matched against the startup tab and (by default) the goto guard. */
	hosts: string[];
	startUrl: string;
	gotoOptions?: {
		waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
		timeout?: number;
	};
	/** Substring that suppresses navigation (defaults to any of `hosts`). */
	gotoUnlessIncludes?: string;
	navigatingMessage?: string;
	onProgress: ProgressFn;
}

/**
 * Reuse the provider tab opened at Chrome startup (closing leftover
 * duplicates) instead of grabbing pages()[0] — which hijacks whatever tab
 * happens to be first and creates a second, duplicate tab. Navigates to
 * `startUrl` when the current URL does not match.
 */
export async function openProviderTab(
	context: BrowserContext,
	opts: ProviderTabOptions,
): Promise<{ page: Page; userAgent: string }> {
	const page = (await reuseExistingTab(context, opts.hosts)) ?? (await context.newPage());
	const needsNav = opts.gotoUnlessIncludes
		? !page.url().includes(opts.gotoUnlessIncludes)
		: !opts.hosts.some((h) => page.url().includes(h));
	if (needsNav) {
		if (opts.navigatingMessage) opts.onProgress(opts.navigatingMessage);
		await page.goto(opts.startUrl, opts.gotoOptions);
	}
	const userAgent = await page.evaluate(() => navigator.userAgent);
	return { page, userAgent };
}
