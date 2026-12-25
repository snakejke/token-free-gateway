import { afterEach, describe, expect, test } from "bun:test";
import { PROVIDER_TABS, selectChromeProviderUrls } from "../src/cli/chrome.ts";
import { loadConfig, parseChromeProviders } from "../src/config.ts";

describe("chrome provider tab filter", () => {
	const prevEnv = process.env.TFG_CHROME_PROVIDERS;

	afterEach(() => {
		if (prevEnv === undefined) delete process.env.TFG_CHROME_PROVIDERS;
		else process.env.TFG_CHROME_PROVIDERS = prevEnv;
	});

	test("empty or undefined filter keeps the legacy all-tabs behaviour", () => {
		expect(PROVIDER_TABS).toHaveLength(13);
		expect(selectChromeProviderUrls(undefined)).toHaveLength(13);
		expect(selectChromeProviderUrls([])).toEqual(PROVIDER_TABS.map((tab) => tab.url));
		expect(selectChromeProviderUrls(["  "])).toHaveLength(13);
	});

	test("non-empty filter opens only the selected providers' tabs", () => {
		expect(selectChromeProviderUrls(["claude-web", "deepseek-web"])).toEqual([
			"https://claude.ai/new",
			"https://chat.deepseek.com/",
		]);
		// case-insensitive, whitespace tolerated, tab order (not filter order)
		expect(selectChromeProviderUrls([" DeepSeek-Web ", "CLAUDE-WEB"])).toEqual([
			"https://claude.ai/new",
			"https://chat.deepseek.com/",
		]);
		expect(selectChromeProviderUrls(["gemini-web"])).toEqual(["https://gemini.google.com/app"]);
	});

	test("unknown provider ids match nothing", () => {
		expect(selectChromeProviderUrls(["nope-web"])).toEqual([]);
		expect(selectChromeProviderUrls(["claude-web", "nope-web"])).toEqual(["https://claude.ai/new"]);
	});

	test("parseChromeProviders: env wins over file, blank entries dropped", () => {
		expect(parseChromeProviders("claude-web, deepseek-web", ["gemini-web"])).toEqual([
			"claude-web",
			"deepseek-web",
		]);
		expect(parseChromeProviders("", ["gemini-web"])).toEqual([]);
		expect(parseChromeProviders(undefined, ["gemini-web", 42, " ", "qwen-web"])).toEqual([
			"gemini-web",
			"qwen-web",
		]);
		expect(parseChromeProviders(undefined, undefined)).toEqual([]);
		expect(parseChromeProviders(undefined, "claude-web")).toEqual([]);
	});

	test("loadConfig reads TFG_CHROME_PROVIDERS from the environment", () => {
		process.env.TFG_CHROME_PROVIDERS = "claude-web,deepseek-web";
		expect(loadConfig().chromeProviders).toEqual(["claude-web", "deepseek-web"]);
	});
});
