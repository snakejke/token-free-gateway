import { describe, expect, test } from "bun:test";
import { domToMarkdown, type DomTreeNode } from "../src/browser/dom-markdown.ts";

const tx = (text: string): DomTreeNode => ({ tag: "#text", text });
const el = (
	tag: string,
	children: Array<DomTreeNode | string> = [],
	attrs?: Record<string, string>,
): DomTreeNode => ({
	tag,
	attrs,
	children: children.map((c) => (typeof c === "string" ? tx(c) : c)),
});

describe("domToMarkdown", () => {
	test("headings, paragraphs and inline formatting", () => {
		const md = domToMarkdown(
			el("div", [
				el("h2", ["Заголовок"]),
				el("p", [
					"Обычный ",
					el("strong", ["жирный"]),
					" и ",
					el("em", ["курсив"]),
					", код ",
					el("code", ["nim c"]),
					" и ",
					el("a", ["ссылка"], { href: "https://example.com" }),
					".",
				]),
			]),
		);
		expect(md).toBe(
			"## Заголовок\n\nОбычный **жирный** и *курсив*, код `nim c` и [ссылка](https://example.com).",
		);
	});

	test("nested unordered and ordered lists", () => {
		const md = domToMarkdown(
			el("ul", [
				el("li", ["первый"]),
				el("li", ["второй", el("ul", [el("li", ["вложенный"]), el("li", ["ещё"])])]),
				el("li", ["третий"]),
			]),
		);
		expect(md).toBe("- первый\n- второй\n  - вложенный\n  - ещё\n- третий");

		const ordered = domToMarkdown(
			el("ol", [el("li", ["шаг один"]), el("li", ["шаг два"])]),
		);
		expect(ordered).toBe("1. шаг один\n2. шаг два");
	});

	test("table becomes a GFM table", () => {
		const md = domToMarkdown(
			el("table", [
				el("thead", [el("tr", [el("th", ["Имя"]), el("th", ["Значение"])])]),
				el("tbody", [
					el("tr", [el("td", ["a | b"]), el("td", ["1"])]),
					el("tr", [el("td", ["c"]), el("td", ["2"])]),
				]),
			]),
		);
		expect(md).toBe(
			"| Имя | Значение |\n| --- | --- |\n| a \\| b | 1 |\n| c | 2 |",
		);
	});

	test("Gemini <code-block> with language header and UI buttons", () => {
		const nimCode = 'echo "Привет, мир!"  # комментарий с кириллицей\nvar x = 42';
		const md = domToMarkdown(
			el("div", [
				el("p", ["Пример на Nim:"]),
				el("code-block", [
					el("div", [
						el("span", ["Nim"]),
						el("button", ["Copy code"]),
						el("button", ["Download code"]),
					]),
					el("pre", [el("code", [nimCode])]),
				]),
				el("p", ["Готово."]),
			]),
		);
		expect(md).toBe(
			'Пример на Nim:\n\n```nim\necho "Привет, мир!"  # комментарий с кириллицей\nvar x = 42\n```\n\nГотово.',
		);
		expect(md).not.toContain("Copy code");
		expect(md).not.toContain("Download code");
	});

	test("pre/code with language class keeps Bash code verbatim", () => {
		const bashCode = '#!/usr/bin/env bash\nprintf \'привет\\n\' > "файл.txt"';
		const md = domToMarkdown(
			el("pre", [el("code", [bashCode], { class: "language-bash" })]),
		);
		expect(md).toBe(`\`\`\`bash\n${bashCode}\n\`\`\``);
	});

	test("UI chrome labels and buttons are stripped", () => {
		const md = domToMarkdown(
			el("div", [
				el("p", ["Настоящий ответ."]),
				el("div", [
					el("button", ["Good response"]),
					el("button", ["Bad response"]),
					el("button", ["Redo"]),
					el("button", ["Show more options"]),
					el("span", ["Copy code"]),
				]),
				el("p", ["Copy"]),
			]),
		);
		expect(md).toBe("Настоящий ответ.");
	});

	test("code-block nested inside a paragraph still fences", () => {
		const md = domToMarkdown(
			el("div", [
				el("p", [
					el("code-block", [
						el("div", [el("span", ["Nim"]), el("button", ["Copy code"])]),
						el("pre", [el("code", ["echo \"hello\""])]),
					]),
				]),
			]),
		);
		expect(md).toBe("```nim\necho \"hello\"\n```");
	});

	test("blockquote and bare inline container", () => {
		const md = domToMarkdown(
			el("div", [
				el("blockquote", [el("p", ["цитата"])]),
				el("span", ["свободный текст"]),
			]),
		);
		expect(md).toBe("> цитата\n\nсвободный текст");
	});
});
