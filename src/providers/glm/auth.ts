import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface GlmWebAuth {
	cookie: string;
	userAgent: string;
}

export async function loginGlmWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<GlmWebAuth> {
	const context = await connectDebugChrome(params.onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["chatglm.cn"],
		startUrl: "https://chatglm.cn",
		gotoOptions: { waitUntil: "domcontentloaded" },
		navigatingMessage: "Navigating to ChatGLM...",
		onProgress: params.onProgress,
	});

	params.onProgress("Please login to ChatGLM in the opened browser window...");
	params.onProgress("Waiting for authentication (chatglm_refresh_token cookie)...");

	await page.waitForFunction(
		() => {
			return document.cookie.includes("chatglm_refresh_token");
		},
		{ timeout: 300000 },
	);

	params.onProgress("Login detected, capturing cookies...");
	const cookies = await context.cookies("https://chatglm.cn");
	const cookieString = cookieHeader(cookies);
	params.onProgress("Authentication captured successfully!");

	return { cookie: cookieString, userAgent };
}
