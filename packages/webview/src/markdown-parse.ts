import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import diff from "highlight.js/lib/languages/diff";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import typescript from "highlight.js/lib/languages/typescript";
import { marked, type Token } from "marked";

// This module touches no DOM: the page and the Markdown worker both load it.

for (const [name, language] of Object.entries({ javascript, typescript, json, bash, python, diff }))
	hljs.registerLanguage(name, language);

/** Upper bounds above which syntax highlighting is skipped so huge code blocks stay responsive. */
export const MAX_HIGHLIGHT_CHARS = 200_000;
export const MAX_HIGHLIGHT_LINES = 2_500;

function withinHighlightLimit(source: string): boolean {
	const end = source.endsWith("\n") ? source.length - 1 : source.length;
	if (end > MAX_HIGHLIGHT_CHARS) return false;
	let lines = 1;
	for (let i = 0; i < end; i++) {
		if (source.charCodeAt(i) === 10 && ++lines > MAX_HIGHLIGHT_LINES) return false;
	}
	return true;
}

/** Highlighted HTML (highlight.js spans) of `source`, or undefined when the language is unknown or the block too big. */
export function highlightCode(source: string, language: string): string | undefined {
	if (!hljs.getLanguage(language) || !withinHighlightLimit(source)) return undefined;
	return hljs.highlight(source, { language, ignoreIllegals: true }).value;
}

/** The key a highlighted block is stored under: its language and its text without the final newline. */
export function highlightKey(language: string, source: string): string {
	return `${language}\0${source.endsWith("\n") ? source.slice(0, -1) : source}`;
}

/** Markdown's unsanitized HTML and the highlighted HTML of its fenced blocks, by `highlightKey`. */
export interface ParsedMarkdown {
	html: string;
	highlights: Record<string, string>;
}

/** The heavy half of rendering: parse and highlight. The HTML is unsafe until the page sanitizes it. */
export function parseMarkdown(source: string): ParsedMarkdown {
	const tokens = marked.lexer(source, { async: false, gfm: true });
	const highlights: Record<string, string> = {};
	// This visitor is synchronous. Repeated fences share their highlighted HTML.
	void marked.walkTokens(tokens, (token: Token): void => {
		if (token.type !== "code") return;
		const language = /^[\w+-]+/.exec(token.lang ?? "")?.[0];
		if (!language || token.text.length > MAX_HIGHLIGHT_CHARS + 1) return;
		const key = highlightKey(language, token.text);
		if (highlights[key] !== undefined) return;
		const highlighted = highlightCode(token.text, language);
		if (highlighted !== undefined) highlights[key] = highlighted;
	});
	return { html: marked.parser(tokens, { async: false, gfm: true }), highlights };
}
