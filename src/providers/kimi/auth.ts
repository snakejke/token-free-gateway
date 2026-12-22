import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface KimiWebAuth {
	cookie: string;
	userAgent: string;
	accessToken?: string;
	refreshToken?: string;
}

export async function loginKimiWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<KimiWebAuth> {
	const context = await connectDebugChrome(params.onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["kimi.ai"],
		startUrl: "https://www.kimi.ai/",
		gotoOptions: { waitUntil: "domcontentloaded" },
		navigatingMessage: "Navigating to Kimi...",
		onProgress: params.onProgress,
	});

	params.onProgress("Please login in the browser window...");
	params.onProgress("Waiting for authentication...");

	await page.waitForFunction(
		() => {
			return document.cookie.includes("access_token") || !!localStorage.getItem("access_token");
		},
		{ timeout: 300000 },
	);

	params.onProgress("Login detected, capturing credentials...");

	const cookies = await context.cookies();
	const cookieString = cookieHeader(cookies);
	const localStorageData = await page.evaluate(() => {
		const at = localStorage.getItem("access_token");
		const rt = localStorage.getItem("refresh_token");
		const kimiAuth = document.cookie.includes("kimi-auth")
			? (document.cookie
					.split(";")
					.find((c) => c.trim().startsWith("kimi-auth="))
					?.split("=")[1] ?? "")
			: "";
		return { access_token: at, refresh_token: rt, kimiAuthCookie: kimiAuth };
	});

	params.onProgress("Authentication captured successfully!");

	return {
		cookie: cookieString || `kimi-auth=${localStorageData.kimiAuthCookie}`,
		accessToken: localStorageData.access_token || undefined,
		refreshToken: localStorageData.refresh_token || undefined,
		userAgent,
	};
}
