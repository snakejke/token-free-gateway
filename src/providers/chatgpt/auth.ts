import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface ChatGPTWebAuth {
	accessToken: string;
	cookie: string;
	userAgent: string;
}

export async function loginChatGPTWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<ChatGPTWebAuth> {
	const context = await connectDebugChrome(params.onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["chatgpt.com", "chat.openai.com"],
		startUrl: "https://chatgpt.com/",
		onProgress: params.onProgress,
	});

	params.onProgress("Please login to ChatGPT in the opened browser window...");

	return new Promise<ChatGPTWebAuth>((resolve, reject) => {
		let capturedAccessToken: string | undefined;
		let resolved = false;

		const timeout = setTimeout(() => {
			if (!resolved) {
				reject(new Error("Login timed out (5 minutes)."));
			}
		}, 300000);

		const tryResolve = async () => {
			if (resolved) {
				return;
			}

			try {
				const cookies = await context.cookies(["https://chatgpt.com", "https://chat.openai.com"]);
				if (cookies.length === 0) {
					console.log(`[ChatGPT] No cookies found in context yet.`);
					return;
				}

				const cookieNames = cookies.map((c) => c.name);
				console.log(`[ChatGPT] Found cookies: ${cookieNames.join(", ")}`);

				const sessionCookie = cookies.find((c) => c.name === "__Secure-next-auth.session-token");

				let splitToken = "";
				if (!sessionCookie) {
					const token0 = cookies.find((c) => c.name === "__Secure-next-auth.session-token.0");
					const token1 = cookies.find((c) => c.name === "__Secure-next-auth.session-token.1");
					if (token0 && token1) {
						splitToken = token0.value + token1.value;
						console.log(`[ChatGPT] Found split session token (.0 + .1)`);
					}
				}

				if (sessionCookie || capturedAccessToken || splitToken) {
					const finalToken = capturedAccessToken || sessionCookie?.value || splitToken || "";

					if (finalToken) {
						resolved = true;
						clearTimeout(timeout);
						console.log(`[ChatGPT] Access token captured!`);

						const cookieString = cookieHeader(cookies);

						resolve({
							accessToken: finalToken,
							cookie: cookieString,
							userAgent,
						});
					} else {
						console.log(`[ChatGPT] Waiting for valid session token...`);
					}
				} else {
					console.log(`[ChatGPT] Waiting for session token cookie...`);
				}
			} catch (e: unknown) {
				console.error(`[ChatGPT] Failed to fetch cookies: ${String(e)}`);
			}
		};

		page.on("request", async (request) => {
			const url = request.url();
			if (url.includes("chatgpt.com") || url.includes("openai.com")) {
				const headers = request.headers();
				const cookie = headers.cookie;

				if (cookie) {
					const tokenMatch = cookie.match(/__Secure-next-auth\.session-token=([^;]+)/);
					if (tokenMatch) {
						if (!capturedAccessToken) {
							console.log(`[ChatGPT] Captured session token from request.`);
							capturedAccessToken = tokenMatch[1];
						}
						await tryResolve();
					}
				}
			}
		});

		page.on("response", async (response) => {
			const url = response.url();
			if ((url.includes("chatgpt.com") || url.includes("openai.com")) && response.ok()) {
				await tryResolve();
			}
		});

		page.on("close", () => {
			reject(new Error("Browser window closed before login was captured."));
		});

		const checkInterval = setInterval(async () => {
			await tryResolve();
			if (resolved) {
				clearInterval(checkInterval);
			}
		}, 2000);
	});
}
