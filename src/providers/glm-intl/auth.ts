import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface GlmIntlWebAuth {
	cookie: string;
	userAgent: string;
}

export async function loginGlmIntlWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<GlmIntlWebAuth> {
	const context = await connectDebugChrome(params.onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["chat.z.ai"],
		startUrl: "https://chat.z.ai/",
		gotoOptions: { waitUntil: "domcontentloaded", timeout: 120000 },
		navigatingMessage: "Navigating to GLM International...",
		onProgress: params.onProgress,
	});

	params.onProgress("Please login to GLM International in the opened browser window...");
	params.onProgress("Waiting for authentication...");

	try {
		await page.waitForFunction(
			() => {
				const cookieStr = document.cookie;
				const currentUrl = window.location.href;
				const hasAuthCookie =
					cookieStr.includes("chatglm_refresh_token") ||
					cookieStr.includes("refresh_token") ||
					cookieStr.includes("auth_token") ||
					cookieStr.includes("access_token") ||
					cookieStr.includes("session") ||
					cookieStr.includes("token");
				const isLoggedInUrl =
					currentUrl.includes("chat") ||
					currentUrl.includes("conversation") ||
					currentUrl.includes("dashboard") ||
					(!currentUrl.includes("login") && !currentUrl.includes("auth"));
				const hasChatElements =
					document.querySelector(
						'textarea, [contenteditable="true"], .chat-input, .message-input',
					) !== null;
				return hasAuthCookie || (isLoggedInUrl && hasChatElements);
			},
			{ timeout: 600000, polling: 1000 },
		);
		params.onProgress("Login detected...");
	} catch (error) {
		params.onProgress(
			`Login detection timed out or failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		const cookies = await context.cookies("https://chat.z.ai");
		const cookieNames = cookies.map((c) => c.name).join(", ");
		if (cookies.length === 0) {
			throw new Error(
				`Login timeout. Please ensure you've logged in to chat.z.ai. Cookies: ${cookieNames || "none"}`,
				{ cause: error },
			);
		}
		params.onProgress("Proceeding with available cookies...");
	}

	params.onProgress("Capturing cookies...");
	const cookies = await context.cookies("https://chat.z.ai");
	const cookieString = cookieHeader(cookies);
	params.onProgress("Authentication captured successfully!");

	return { cookie: cookieString, userAgent };
}
