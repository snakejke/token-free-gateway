import { connectDebugChrome, cookieHeader, openProviderTab } from "../shared/cdp-login.ts";

export interface DolaWebAuth {
	sessionid: string;
	ttwid?: string;
	userAgent: string;
	cookie?: string;
	s_v_web_id?: string;
	fp?: string;
}

export async function loginDolaWeb(params: {
	onProgress: (msg: string) => void;
	openUrl: (url: string) => Promise<boolean>;
}): Promise<DolaWebAuth> {
	const context = await connectDebugChrome(params.onProgress);
	const { page, userAgent } = await openProviderTab(context, {
		hosts: ["dola.com"],
		startUrl: "https://www.dola.com/chat/",
		onProgress: params.onProgress,
	});

	params.onProgress("Please login to Dola in the opened browser window...");

	return new Promise<DolaWebAuth>((resolve, reject) => {
		let resolved = false;

		const timeout = setTimeout(() => {
			if (!resolved) reject(new Error("Login timed out (5 minutes)."));
		}, 300000);

		const tryResolve = async () => {
			if (resolved) return;
			try {
				const cookies = await context.cookies(["https://www.dola.com", "https://dola.com"]);
				if (cookies.length === 0) return;

				const sessionidCookie = cookies.find((c) => c.name === "sessionid");
				const ttwidCookie = cookies.find((c) => c.name === "ttwid");

				if (sessionidCookie) {
					resolved = true;
					clearTimeout(timeout);
					const cookieString = cookieHeader(cookies);
					const sVWebIdCookie = cookies.find((c) => c.name === "s_v_web_id");
					const fpCookie = cookies.find((c) => c.name === "fp");
					resolve({
						sessionid: sessionidCookie.value,
						ttwid: ttwidCookie?.value,
						userAgent,
						cookie: cookieString,
						s_v_web_id: sVWebIdCookie?.value,
						fp: fpCookie?.value,
					});
				}
			} catch (e: unknown) {
				console.error(`[Dola] Failed to fetch cookies: ${String(e)}`);
			}
		};

		page.on("request", async (request) => {
			const url = request.url();
			if (url.includes("dola.com")) {
				const headers = request.headers();
				if (headers.cookie?.includes("sessionid")) await tryResolve();
			}
		});

		page.on("response", async (response) => {
			const url = response.url();
			if (url.includes("dola.com") && response.ok()) await tryResolve();
		});

		page.on("close", () => {
			reject(new Error("Browser window closed before login was captured."));
		});

		const checkInterval = setInterval(async () => {
			await tryResolve();
			if (resolved) clearInterval(checkInterval);
		}, 2000);
	});
}
