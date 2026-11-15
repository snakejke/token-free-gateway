/**
 * Pure helpers for choosing a reasoning-capable ("think-able") ChatGPT
 * backend model slug for the `chatgpt-think` gateway model.
 *
 * Everything here is side-effect free so it can be unit-tested without a
 * browser session. The client (client.ts) wires this together with live
 * discovery of the account's model list and an "auto" fallback.
 */

/**
 * Default preference-ordered backend slugs tried for `chatgpt-think`.
 * Only slugs the account actually has are used (see `pickThinkModelSlug`);
 * missing candidates simply fall through to the next one, then to the
 * ranked discovery fallback in `rankThinkModelSlug`.
 */
export const THINK_MODEL_CANDIDATES: readonly string[] = [
	"o3",
	"o1",
	"o4-mini",
	"o3-mini",
	"gpt-6",
	"gpt-5-6",
	"gpt-5-thinking",
	"gpt-5",
];

/**
 * Parse a configured candidate list (e.g. `TFG_CHATGPT_THINK_MODEL="o3, gpt-5"`)
 * into normalized lowercase slugs. Returns [] for empty/blank input.
 */
export function parseThinkCandidates(raw: string | undefined | null): string[] {
	if (!raw) return [];
	return raw
		.split(/[,\s]+/)
		.map((s) => s.toLowerCase().trim())
		.filter(Boolean);
}

/**
 * Rank how suitable a backend slug is as a dedicated reasoning model.
 * Lower is better; `null` means "not think-able" (e.g. `auto`, `gpt-4o`).
 *
 * Ordering: o-series reasoners → explicit thinking slugs → newest GPT
 * flagships → older GPT-5 family, with a penalty so `mini` variants only
 * win when nothing stronger is available.
 */
export function rankThinkModelSlug(slug: string): number | null {
	const low = slug.toLowerCase().trim();
	if (!low || low === "auto") return null;
	let rank: number;
	// Dedicated OpenAI reasoning models: o1, o3, o4-mini, ...
	if (/^o\d/.test(low)) rank = 0;
	// Slugs that explicitly advertise thinking/reasoning: gpt-5-thinking, ...
	else if (/think|reason/.test(low)) rank = 1;
	// GPT-6+ family reasons by default.
	else if (/^gpt-[6-9]/.test(low)) rank = 2;
	// The GPT-5 family reasons by default (gpt-5, gpt-5-6, gpt-5.6-sol, ...).
	else if (/^gpt-5/.test(low)) rank = 3;
	else return null;
	// Prefer flagships over mini variants for think requests.
	if (low.includes("mini")) rank += 5;
	return rank;
}

/**
 * Pick the backend slug a `chatgpt-think` request should use.
 *
 * 1. First configured/default candidate the account actually has.
 * 2. Otherwise the best-ranked discovered slug that looks think-able.
 * 3. Otherwise null → the caller falls back to "auto" + thinking flags.
 */
export function pickThinkModelSlug(
	available: readonly string[],
	candidates: readonly string[] = THINK_MODEL_CANDIDATES,
): string | null {
	// Case-insensitive lookup that preserves the original slug casing.
	const byLower = new Map<string, string>();
	for (const s of available) {
		const key = s.toLowerCase().trim();
		if (key && !byLower.has(key)) byLower.set(key, s);
	}

	for (const candidate of candidates) {
		const hit = byLower.get(candidate.toLowerCase().trim());
		// "auto" is the fallback, never a think-model selection.
		if (hit && hit.toLowerCase() !== "auto") return hit;
	}

	let best: { slug: string; rank: number } | null = null;
	for (const s of byLower.values()) {
		const rank = rankThinkModelSlug(s);
		if (rank === null) continue;
		if (!best || rank < best.rank) best = { slug: s, rank };
	}
	return best?.slug ?? null;
}

/**
 * Map a gateway model ID to the `model` value sent to chatgpt.com.
 *
 * Both canonical IDs (and all legacy aliases) collapse to "auto" here —
 * real reasoning-model selection for `chatgpt-think` happens in
 * `ChatGPTWebClient.resolveThinkBackendModel()`.
 */
export function resolveBaseBackendModel(model: string): string {
	const low = model.toLowerCase().trim();
	// Normalize prefixed form "chatgpt-web/chatgpt-think" -> "chatgpt-think"
	const base = low.includes("/") ? (low.split("/").pop() ?? low) : low;
	// Canonical models
	if (base === "chatgpt-auto") return "auto";
	// "Think" resolves to a think-able slug (or "auto" + thinking flags) in
	// the client; "auto" is the safe base value.
	if (base === "chatgpt-think") return "auto";
	// Legacy aliases (backward compat)
	if (["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5", "gpt-4o", "gpt-4"].includes(base))
		return "auto";
	return model;
}
