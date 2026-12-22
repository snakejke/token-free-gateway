import type { ProviderDefinition } from "../types.ts";
import type { GeminiWebAuth } from "./auth.ts";
import { loginGeminiWeb } from "./auth.ts";
import { GeminiWebClient } from "./client.ts";

export const definition: ProviderDefinition = {
	id: "gemini-web",
	name: "Gemini Web",
	models: [
		{ id: "gemini", name: "Gemini (active UI mode)" },
		{ id: "gemini-neon", name: "Gemini Neon" },
		{ id: "gemini-helium", name: "Gemini Helium" },
		{ id: "gemini-auto", name: "Gemini Auto" },
	],
	factory: (credentials) => new GeminiWebClient(credentials as GeminiWebAuth),
	loginFn: loginGeminiWeb,
};
