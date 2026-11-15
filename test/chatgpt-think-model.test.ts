import { describe, expect, test } from "bun:test";
import {
	parseThinkCandidates,
	pickThinkModelSlug,
	rankThinkModelSlug,
	resolveBaseBackendModel,
	THINK_MODEL_CANDIDATES,
} from "../src/providers/chatgpt/think-model.ts";

describe("resolveBaseBackendModel", () => {
	test("maps canonical gateway IDs to auto", () => {
		expect(resolveBaseBackendModel("chatgpt-auto")).toBe("auto");
		expect(resolveBaseBackendModel("chatgpt-think")).toBe("auto");
		expect(resolveBaseBackendModel("chatgpt-web/chatgpt-think")).toBe("auto");
	});

	test("maps legacy aliases to auto", () => {
		expect(resolveBaseBackendModel("gpt-5")).toBe("auto");
		expect(resolveBaseBackendModel("gpt-4o")).toBe("auto");
		expect(resolveBaseBackendModel("gpt-5.6-sol")).toBe("auto");
	});

	test("passes unknown slugs through unchanged", () => {
		expect(resolveBaseBackendModel("o3")).toBe("o3");
	});
});

describe("parseThinkCandidates", () => {
	test("splits comma-separated lists", () => {
		expect(parseThinkCandidates("o3, gpt-5")).toEqual(["o3", "gpt-5"]);
	});

	test("splits whitespace-separated lists and normalizes case", () => {
		expect(parseThinkCandidates(" O1  o3-mini ")).toEqual(["o1", "o3-mini"]);
	});

	test("returns [] for empty input", () => {
		expect(parseThinkCandidates("")).toEqual([]);
		expect(parseThinkCandidates("  ")).toEqual([]);
		expect(parseThinkCandidates(undefined)).toEqual([]);
		expect(parseThinkCandidates(null)).toEqual([]);
	});
});

describe("rankThinkModelSlug", () => {
	test("ranks dedicated reasoning models first", () => {
		expect(rankThinkModelSlug("o3")).toBe(0);
		expect(rankThinkModelSlug("O1")).toBe(0);
		expect(rankThinkModelSlug("o4")).toBe(0);
	});

	test("ranks explicit thinking slugs next", () => {
		expect(rankThinkModelSlug("gpt-5-thinking")).toBe(1);
		expect(rankThinkModelSlug("some-reasoner")).toBe(1);
	});

	test("ranks newer GPT flagships above the GPT-5 family", () => {
		expect(rankThinkModelSlug("gpt-6")).toBe(2);
		expect(rankThinkModelSlug("gpt-5")).toBe(3);
		expect(rankThinkModelSlug("gpt-5-6")).toBe(3);
		expect(rankThinkModelSlug("gpt-5.6-sol")).toBe(3);
	});

	test("penalizes mini variants so flagships win", () => {
		expect(rankThinkModelSlug("gpt-6-mini")).toBe(7);
		expect(rankThinkModelSlug("gpt-5-6-mini")).toBe(8);
		expect(rankThinkModelSlug("o4-mini")).toBe(5);
	});

	test("rejects non-reasoning slugs", () => {
		expect(rankThinkModelSlug("auto")).toBeNull();
		expect(rankThinkModelSlug("gpt-4o")).toBeNull();
		expect(rankThinkModelSlug("gpt-4o-mini")).toBeNull();
		expect(rankThinkModelSlug("")).toBeNull();
	});
});

describe("pickThinkModelSlug", () => {
	test("prefers configured candidates in order", () => {
		expect(pickThinkModelSlug(["auto", "gpt-4o", "o1", "o3"], ["o3", "o1"])).toBe("o3");
		expect(pickThinkModelSlug(["auto", "gpt-4o", "o1", "o3"], ["gpt-5", "o1"])).toBe("o1");
	});

	test("falls back to discovered think-able slugs when no candidate matches", () => {
		expect(pickThinkModelSlug(["auto", "gpt-4o", "gpt-5"], ["o3"])).toBe("gpt-5");
		expect(pickThinkModelSlug(["auto", "gpt-4o", "o1-mini"])).toBe("o1-mini");
	});

	test("uses the default candidate list when none is provided", () => {
		expect(pickThinkModelSlug(["auto", "gpt-4o", "o1"])).toBe("o1");
		expect(pickThinkModelSlug(["auto", "gpt-5"])).toBe("gpt-5");
	});

	test("returns null when the account has no think-able model", () => {
		expect(pickThinkModelSlug(["auto", "gpt-4o"], ["o3"])).toBeNull();
		expect(pickThinkModelSlug([], ["o3"])).toBeNull();
	});

	test("never selects auto", () => {
		expect(pickThinkModelSlug(["auto"], THINK_MODEL_CANDIDATES)).toBeNull();
	});

	test("matches case-insensitively but preserves original casing", () => {
		expect(pickThinkModelSlug(["Auto", "O3"], ["o3"])).toBe("O3");
	});

	test("skips configured candidates that are only whitespace", () => {
		expect(pickThinkModelSlug(["auto", "gpt-5"], parseThinkCandidates("o3, ,  "))).toBe("gpt-5");
	});

	test("handles a real account lineup without o-series", () => {
		// Captured from chatgpt.com/backend-api/models: gpt-5-5, gpt-5-6,
		// gpt-5-3-mini, gpt-5-5-mini, gpt-5-6-mini, gpt-6, gpt-6-mini, auto.
		const available = [
			"gpt-5-5",
			"gpt-5-6",
			"gpt-5-3-mini",
			"gpt-5-5-mini",
			"gpt-5-6-mini",
			"gpt-6",
			"gpt-6-mini",
			"auto",
		];
		// Default candidates (o-series) are all missing → ranked fallback.
		expect(pickThinkModelSlug(available)).toBe("gpt-6");
		// An explicit configuration wins when the account has it.
		expect(pickThinkModelSlug(available, ["gpt-5-6", "gpt-6"])).toBe("gpt-5-6");
		// Only minis left → still picks the strongest available.
		expect(pickThinkModelSlug(["auto", "gpt-6-mini", "gpt-5-5-mini"])).toBe("gpt-6-mini");
	});
});
