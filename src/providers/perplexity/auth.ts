import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface PerplexityWebAuth {
	cookie: string;
	userAgent: string;
}

export async function loginPerplexityWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<PerplexityWebAuth> {
	const context = await connectDebugChrome(params.onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["perplexity.ai"],
		startUrl: "https://www.perplexity.ai",
		gotoOptions: { waitUntil: "domcontentloaded" },
		navigatingMessage: "Navigating to Perplexity...",
		onProgress: params.onProgress,
	});

	params.onProgress("Please login in the browser window...");
	params.onProgress("Waiting for authentication...");

	await page.waitForFunction(
		() => {
			return (
				document.cookie.includes("__Secure-next-auth.session-token") ||
				document.cookie.includes("intercom_session") ||
				document.cookie.includes("perplexity_") ||
				document.cookie.includes("next-auth.session-token") ||
				(window.location.pathname === "/" &&
					!document.querySelector('button[data-testid="login-button"]'))
			);
		},
		{ timeout: 300000 },
	);

	params.onProgress("Login detected, capturing cookies...");

	const cookies = await context.cookies();
	const cookieString = cookieHeader(cookies);

	params.onProgress("Authentication captured successfully!");

	return {
		cookie: cookieString,
		userAgent,
	};
}
