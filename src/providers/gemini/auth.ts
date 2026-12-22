import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface GeminiWebAuth {
	cookie: string;
	userAgent: string;
}

export async function loginGeminiWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<GeminiWebAuth> {
	const onProgress = params.onProgress;
	const context = await connectDebugChrome(onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["gemini.google.com"],
		startUrl: "https://gemini.google.com/app",
		gotoOptions: { waitUntil: "domcontentloaded" },
		navigatingMessage: "Navigating to Gemini...",
		onProgress: onProgress,
	});

	onProgress("Please sign in in the browser window...");
	onProgress("Waiting for Google authentication cookies...");

	await page.waitForFunction(
		() => document.cookie.includes("SID=") || document.cookie.includes("__Secure-1PSID="),
		{ timeout: 300000 },
	);

	onProgress("Login detected, capturing cookies...");
	const cookies = await context.cookies();
	const cookieString = cookieHeader(cookies);
	onProgress("Authentication captured successfully.");

	return { cookie: cookieString, userAgent };
}
