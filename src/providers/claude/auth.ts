import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface ClaudeWebAuth {
	sessionKey: string;
	cookie: string;
	userAgent: string;
	organizationId?: string;
}

export async function loginClaudeWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<ClaudeWebAuth> {
	const context = await connectDebugChrome(params.onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["claude.ai"],
		startUrl: "https://claude.ai/",
		onProgress: params.onProgress,
	});

	params.onProgress("Please login to Claude in the opened browser window...");

	return new Promise<ClaudeWebAuth>((resolve, reject) => {
		let capturedSessionKey: string | undefined;
		let resolved = false;

		const timeout = setTimeout(() => {
			if (!resolved) reject(new Error("Login timed out (5 minutes)."));
		}, 300000);

		const tryResolve = async () => {
			if (resolved) return;
			try {
				const cookies = await context.cookies(["https://claude.ai", "https://www.claude.ai"]);
				if (cookies.length === 0) return;

				const sessionKeyCookie = cookies.find(
					(c) =>
						c.name === "sessionKey" ||
						c.value.startsWith("sk-ant-sid01-") ||
						c.value.startsWith("sk-ant-sid02-"),
				);

				const finalKey = capturedSessionKey || sessionKeyCookie?.value || "";
				if (finalKey.startsWith("sk-ant-sid01-") || finalKey.startsWith("sk-ant-sid02-")) {
					resolved = true;
					clearTimeout(timeout);
					const cookieString = cookieHeader(cookies);
					resolve({ sessionKey: finalKey, cookie: cookieString, userAgent });
				}
			} catch (e) {
				console.error(`[Claude] Failed to fetch cookies: ${e}`);
			}
		};

		page.on("request", async (request) => {
			if (request.url().includes("claude.ai")) {
				const cookie = request.headers().cookie;
				if (cookie) {
					const match = cookie.match(/sessionKey=([^;]+)/);
					if (match?.[1]?.startsWith("sk-ant-sid01-") || match?.[1]?.startsWith("sk-ant-sid02-")) {
						if (!capturedSessionKey) capturedSessionKey = match[1];
						await tryResolve();
					}
				}
			}
		});

		page.on("response", async (response) => {
			if (response.url().includes("claude.ai") && response.ok()) await tryResolve();
		});

		page.on("close", () => reject(new Error("Browser window closed before login.")));

		const interval = setInterval(async () => {
			await tryResolve();
			if (resolved) clearInterval(interval);
		}, 2000);
	});
}
