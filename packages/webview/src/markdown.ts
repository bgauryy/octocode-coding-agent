/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import diff from "highlight.js/lib/languages/diff";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import typescript from "highlight.js/lib/languages/typescript";
import { marked } from "marked";
import { safeWebLink } from "./link.ts";

for (const [name, language] of Object.entries({ javascript, typescript, json, bash, python, diff }))
	hljs.registerLanguage(name, language);

/** Tags a sanitized fragment may contain; renderers must not add others. */
export const MARKDOWN_TAGS = [
	"p",
	"br",
	"hr",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"strong",
	"em",
	"del",
	"blockquote",
	"ul",
	"ol",
	"li",
	"pre",
	"code",
	"a",
	"table",
	"thead",
	"tbody",
	"tr",
	"th",
	"td",
	"span",
] as const;

/** The language a fenced block declared, when it is one this page can highlight or label. */
export function codeLanguage(code: Element): string | undefined {
	return code.className.match(/^language-([\w+-]+)$/)?.[1];
}

/** The options every page render parses with; streamed blocks lex and render with the same ones. */
export function markdownOptions() {
	return { ...marked.defaults, async: false as const, gfm: true };
}

/** Parse, then sanitize (`sanitizeMarkdownHtml`). */
export function sanitizeMarkdown(source: string): DocumentFragment {
	return sanitizeMarkdownHtml(marked.parse(source, { async: false, gfm: true }));
}

/** Upper bounds above which syntax highlighting is skipped so huge code blocks stay responsive. */
export const MAX_HIGHLIGHT_CHARS = 200_000;
export const MAX_HIGHLIGHT_LINES = 2_500;

const HLJS_ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#x27;": "'",
	"&#39;": "'",
};

function withinHighlightLimit(source: string): boolean {
	const end = source.endsWith("\n") ? source.length - 1 : source.length;
	if (end > MAX_HIGHLIGHT_CHARS) return false;
	let lines = 1;
	for (let i = 0; i < end; i++) {
		if (source.charCodeAt(i) === 10 && ++lines > MAX_HIGHLIGHT_LINES) return false;
	}
	return true;
}

function decodeHljsText(escaped: string): string {
	return escaped.includes("&")
		? escaped.replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, (entity) => HLJS_ENTITIES[entity] ?? entity)
		: escaped;
}

/** Build highlight span and text nodes directly without a second HTML sanitizer pass. */
function highlightedFragment(doc: Document, highlighted: string): DocumentFragment {
	const root = doc.createDocumentFragment();
	const stack: Array<DocumentFragment | HTMLElement> = [root];
	const tagPattern = /<span class="([\w -]+)">|<\/span>/g;
	let cursor = 0;
	for (const match of highlighted.matchAll(tagPattern)) {
		const index = match.index ?? 0;
		if (index > cursor) {
			stack[stack.length - 1].appendChild(doc.createTextNode(decodeHljsText(highlighted.slice(cursor, index))));
		}
		if (match[1] !== undefined) {
			const span = doc.createElement("span");
			span.className = match[1];
			stack[stack.length - 1].appendChild(span);
			stack.push(span);
		} else if (stack.length > 1) {
			stack.pop();
		}
		cursor = index + match[0].length;
	}
	if (cursor < highlighted.length) {
		stack[stack.length - 1].appendChild(doc.createTextNode(decodeHljsText(highlighted.slice(cursor))));
	}
	return root;
}

/**
 * Sanitize Markdown's HTML to an allowlisted fragment in one sanitizer pass: links are external-only and open in a new
 * tab, only a code block's language class is kept, and bounded known-language blocks gain highlight span nodes.
 */
export function sanitizeMarkdownHtml(html: string): DocumentFragment {
	const fragment = DOMPurify.sanitize(html, {
		ALLOWED_TAGS: MARKDOWN_TAGS.filter((tag) => tag !== "span"),
		ALLOWED_ATTR: ["href", "title", "class", "start"],
		ALLOW_DATA_ATTR: false,
		ALLOW_ARIA_ATTR: false,
		RETURN_DOM_FRAGMENT: true,
	});
	for (const link of fragment.querySelectorAll("a")) {
		const href = safeWebLink(link.getAttribute("href") ?? "");
		if (href) {
			link.href = href;
			link.target = "_blank";
			link.rel = "noopener noreferrer";
		} else link.removeAttribute("href");
	}
	for (const element of fragment.querySelectorAll("[class]")) {
		const language =
			element.tagName === "CODE" ? [...element.classList].find((name) => /^language-[\w+-]+$/.test(name)) : undefined;
		element.removeAttribute("class");
		if (language) element.className = language;
	}
	for (const code of fragment.querySelectorAll("pre > code")) {
		const language = codeLanguage(code);
		if (!language || !hljs.getLanguage(language)) continue;
		const source = code.textContent ?? "";
		if (!withinHighlightLimit(source)) continue;
		const highlighted = hljs.highlight(source, { language, ignoreIllegals: true }).value;
		code.replaceChildren(highlightedFragment(code.ownerDocument, highlighted));
	}
	return fragment;
}
