/**
 * Pure DOM-tree -> Markdown converter for chat-response extraction.
 *
 * The input is a *serialized* DOM subtree (plain JSON), which keeps this
 * module usable both inside `page.evaluate` results (the client serializes
 * the element in the browser, converts here in Node) and in unit tests
 * without a real DOM. Shape:
 *
 *   { tag: "p", attrs: {...}, children: [ { tag: "#text", text: "hi" } ] }
 *
 * Handles: headings, paragraphs, emphasis/links/inline code, nested
 * ul/ol/li, tables (GFM), blockquotes, <pre>/<code-block> fenced code with
 * language detection, and stripping of chat-UI chrome (buttons such as
 * "Copy code" / "Good response", icon-only subtrees).
 */

export interface DomTreeNode {
	tag: string;
	text?: string;
	attrs?: Record<string, string>;
	children?: DomTreeNode[];
}

const SKIP_TAGS = new Set([
	"script",
	"style",
	"button",
	"svg",
	"input",
	"textarea",
	"select",
	"noscript",
	"iframe",
]);

/** Exact visible labels of chat-UI chrome; leaf elements with only this
 * text are dropped even when they are not <button> elements. */
const UI_LABELS = new Set([
	"Copy code",
	"Download code",
	"Copy",
	"Share",
	"Good response",
	"Bad response",
	"Redo",
	"Show more options",
	"More options",
	"Read aloud",
	"Listen",
	"Edit",
]);

const BLOCK_TAGS = new Set([
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"p",
	"ul",
	"ol",
	"table",
	"blockquote",
	"pre",
	"code-block",
	"hr",
]);

function tagOf(node: DomTreeNode): string {
	return (node.tag || "").toLowerCase();
}

/** Raw concatenated text of a subtree, skipping UI chrome (buttons/svg). */
export function rawText(node: DomTreeNode): string {
	const tag = tagOf(node);
	if (tag === "#text") return node.text ?? "";
	if (SKIP_TAGS.has(tag)) return "";
	return (node.children ?? []).map(rawText).join("");
}

function findFirst(node: DomTreeNode, pred: (n: DomTreeNode) => boolean): DomTreeNode | null {
	if (pred(node)) return node;
	for (const child of node.children ?? []) {
		const hit = findFirst(child, pred);
		if (hit) return hit;
	}
	return null;
}

function classAttr(node: DomTreeNode): string {
	return node.attrs?.class ?? "";
}

function isCodeBlockNode(node: DomTreeNode): boolean {
	const tag = tagOf(node);
	return tag === "pre" || tag === "code-block" || classAttr(node).includes("code-block");
}

function detectLanguage(node: DomTreeNode): string {
	const direct = node.attrs?.["data-language"] ?? node.attrs?.["data-lang"];
	if (direct) return direct.trim().toLowerCase();

	const classLang = classAttr(node).match(/language-([\w+#.-]+)/i)?.[1];
	if (classLang) return classLang.toLowerCase();

	const codeEl = findFirst(node, (n) => tagOf(n) === "code");
	const codeClassLang = codeEl ? classAttr(codeEl).match(/language-([\w+#.-]+)/i)?.[1] : undefined;
	if (codeClassLang) return codeClassLang.toLowerCase();

	// language-* class may sit on <pre> or a wrapper instead of <code>.
	const anyClassLang = findFirst(node, (n) => /language-[\w+#.-]+/.test(classAttr(n)));
	const anyLang = anyClassLang
		? classAttr(anyClassLang).match(/language-([\w+#.-]+)/i)?.[1]
		: undefined;
	if (anyLang) return anyLang.toLowerCase();

	// Gemini <code-block> renders a small header with the language label
	// (e.g. "Nim", "Bash") next to the Copy/Download buttons. Take the
	// first short token that appears outside <pre>/<code> and buttons.
	const walk = (n: DomTreeNode): string | null => {
		const tag = tagOf(n);
		if (tag === "pre" || tag === "code" || SKIP_TAGS.has(tag)) return null;
		if (n !== node && isCodeBlockNode(n)) return null;
		for (const child of n.children ?? []) {
			if (tagOf(child) === "#text") {
				const text = (child.text ?? "").trim();
				if (/^[A-Za-z][\w+#.-]{0,19}$/.test(text) && !UI_LABELS.has(text)) return text;
			} else if (!isCodeBlockNode(child) && tagOf(child) !== "pre" && tagOf(child) !== "code") {
				// Header label may be the sole text of a wrapper element.
				const directText = (child.children ?? [])
					.filter((c) => tagOf(c) === "#text")
					.map((c) => c.text ?? "")
					.join("")
					.trim();
				if (/^[A-Za-z][\w+#.-]{0,19}$/.test(directText) && !UI_LABELS.has(directText)) {
					return directText;
				}
				const hit = walk(child);
				if (hit) return hit;
			} else {
				const hit = walk(child);
				if (hit) return hit;
			}
		}
		return null;
	};
	return (walk(node) ?? "").toLowerCase();
}

function renderCodeBlock(node: DomTreeNode): string {
	const preEl = findFirst(node, (n) => tagOf(n) === "pre");
	const codeEl =
		preEl?.children?.find((c) => tagOf(c) === "code") ??
		findFirst(node, (n) => tagOf(n) === "code");

	let code: string;
	if (preEl) code = rawText(preEl);
	else if (codeEl) code = rawText(codeEl);
	else code = rawText(node).replace(/^\s*[A-Za-z][\w+#.-]{0,19}\s*\n/, "");

	code = code.replace(/\r\n/g, "\n").replace(/\n+$/, "");
	const lang = detectLanguage(node);
	const fence = code.includes("```") ? "````" : "```";
	return `${fence}${lang}\n${code}\n${fence}`;
}

function collapseInline(text: string): string {
	return text.replace(/[\s\u00a0]+/g, " ");
}

function renderInline(node: DomTreeNode): string {
	const tag = tagOf(node);
	if (tag === "#text") return collapseInline(node.text ?? "");
	if (SKIP_TAGS.has(tag)) return "";
	// Code blocks can be nested inside a paragraph in Gemini's DOM; even in
	// inline context they must render as fenced blocks, not inline code.
	if (isCodeBlockNode(node)) return renderCodeBlock(node);

	switch (tag) {
		case "br":
			return " ";
		case "strong":
		case "b": {
			const inner = renderInlineChildren(node).trim();
			return inner ? `**${inner}**` : "";
		}
		case "em":
		case "i": {
			const inner = renderInlineChildren(node).trim();
			return inner ? `*${inner}*` : "";
		}
		case "s":
		case "del":
		case "strike": {
			const inner = renderInlineChildren(node).trim();
			return inner ? `~~${inner}~~` : "";
		}
		case "code": {
			// Preserve newlines: a multi-line program captured as inline code
			// (mid-stream render) must stay compilable when extracted to a file.
			const inner = rawText(node).replace(/\r\n/g, "\n").trim();
			if (!inner) return "";
			return inner.includes("`") ? `\`\`${inner}\`\`` : `\`${inner}\``;
		}
		case "a": {
			const inner = renderInlineChildren(node).trim();
			const href = (node.attrs?.href ?? "").trim();
			if (!inner) return "";
			if (!href || href === inner || href.startsWith("javascript:") || href.startsWith("data:")) {
				return inner;
			}
			return `[${inner}](${href})`;
		}
		case "img": {
			const alt = (node.attrs?.alt ?? "").trim();
			const src = (node.attrs?.src ?? "").trim();
			if (src && !src.startsWith("data:")) return alt ? `![${alt}](${src})` : "";
			return alt;
		}
		default:
			return renderInlineChildren(node);
	}
}

function renderInlineChildren(node: DomTreeNode): string {
	return (node.children ?? []).map(renderInline).join("");
}

function isBlockNode(node: DomTreeNode): boolean {
	return BLOCK_TAGS.has(tagOf(node));
}

function isUiLeaf(node: DomTreeNode): boolean {
	const text = rawText(node).trim();
	return UI_LABELS.has(text);
}

function renderList(node: DomTreeNode, depth: number): string {
	const ordered = tagOf(node) === "ol";
	const indent = "  ".repeat(depth);
	const lines: string[] = [];
	let index = 0;
	for (const child of node.children ?? []) {
		if (tagOf(child) !== "li") continue;
		index++;
		const nestedLists = (child.children ?? []).filter((c) => {
			const t = tagOf(c);
			return t === "ul" || t === "ol";
		});
		const inlineChildren = (child.children ?? []).filter((c) => !nestedLists.includes(c));
		const text = inlineChildren
			.map((c) => (isBlockNode(c) ? renderBlock(c) : renderInline(c)))
			.join("")
			.replace(/\n{2,}/g, "\n")
			.trim();
		const marker = ordered ? `${index}. ` : "- ";
		lines.push(`${indent}${marker}${text}`);
		for (const nested of nestedLists) {
			lines.push(renderList(nested, depth + 1));
		}
	}
	return lines.join("\n");
}

function renderTable(node: DomTreeNode): string {
	const rows: string[][] = [];
	const collectRows = (n: DomTreeNode) => {
		for (const child of n.children ?? []) {
			const tag = tagOf(child);
			if (tag === "tr") {
				const cells = (child.children ?? [])
					.filter((c) => tagOf(c) === "th" || tagOf(c) === "td")
					.map((c) => renderInlineChildren(c).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim());
				if (cells.length) rows.push(cells);
			} else if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
				collectRows(child);
			}
		}
	};
	collectRows(node);
	if (!rows.length) return "";

	const width = Math.max(...rows.map((r) => r.length));
	const pad = (r: string[]) => [...r, ...Array<string>(width - r.length).fill("")].slice(0, width);
	const [header, ...body] = rows.map(pad) as [string[], ...string[][]];
	const lines = [
		`| ${header.join(" | ")} |`,
		`| ${header.map(() => "---").join(" | ")} |`,
		...body.map((r) => `| ${r.join(" | ")} |`),
	];
	return lines.join("\n");
}

/** Render a node as a block-level Markdown chunk (no trailing newline). */
function renderBlock(node: DomTreeNode): string {
	const tag = tagOf(node);
	if (SKIP_TAGS.has(tag)) return "";

	if (isCodeBlockNode(node)) return renderCodeBlock(node);

	if (/^h[1-6]$/.test(tag)) {
		const level = Number(tag[1]);
		return `${"#".repeat(level)} ${renderInlineChildren(node).trim()}`;
	}

	switch (tag) {
		case "p": {
			if (isUiLeaf(node)) return "";
			return renderInlineChildren(node)
				.trim()
				.replace(/[ \t]{2,}/g, " ");
		}
		case "hr":
			return "---";
		case "ul":
		case "ol":
			return renderList(node, 0);
		case "table":
			return renderTable(node);
		case "blockquote": {
			const inner = renderContainer(node);
			return inner
				.split("\n")
				.map((line) => (line ? `> ${line}` : ">"))
				.join("\n");
		}
		default:
			return renderContainer(node);
	}
}

/**
 * Render a container: consecutive inline children form one paragraph,
 * block children flush the paragraph and render as their own blocks.
 * Blocks are joined with a blank line.
 */
function renderContainer(node: DomTreeNode): string {
	const blocks: string[] = [];
	let inlineBuffer = "";

	const flushInline = () => {
		const text = inlineBuffer.trim().replace(/[ \t]{2,}/g, " ");
		inlineBuffer = "";
		if (text && !UI_LABELS.has(text)) blocks.push(text);
	};

	for (const child of node.children ?? []) {
		const tag = tagOf(child);
		if (SKIP_TAGS.has(tag)) continue;
		if (isBlockNode(child) || isCodeBlockNode(child)) {
			flushInline();
			const rendered = renderBlock(child).trim();
			if (rendered) blocks.push(rendered);
		} else {
			inlineBuffer += renderInline(child);
		}
	}
	flushInline();
	return blocks.join("\n\n");
}

/** Convert a serialized DOM subtree to Markdown. */
export function domToMarkdown(root: DomTreeNode): string {
	const rendered =
		isBlockNode(root) || isCodeBlockNode(root) ? renderBlock(root) : renderContainer(root);
	return rendered
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
