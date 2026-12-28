/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import DOMPurify from "dompurify";
import { safeWebLink } from "./link.ts";
import type { MarkdownWorkerReply, MarkdownWorkerRequest } from "./markdown.worker.ts";
import {
	highlightCode,
	highlightKey,
	MAX_HIGHLIGHT_CHARS,
	MAX_HIGHLIGHT_LINES,
	type ParsedMarkdown,
	parseMarkdown,
} from "./markdown-parse.ts";
import { marked } from "marked";

/** Where both page servers serve the off-thread Markdown + syntax-highlight Web Worker (`worker-src 'self'`). */
export const MARKDOWN_WORKER_ROUTE = "/octocode-markdown.worker.js";

export { MAX_HIGHLIGHT_CHARS, MAX_HIGHLIGHT_LINES };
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

/** Text shorter than this renders on the page's thread: a worker round trip would cost more than the parse. */
export const OFFLOAD_MIN_CHARS = 4096;

/** A worker the page can send Markdown to; tests and hosts with their own bundle supply one. */
export interface MarkdownWorkerLike {
	postMessage(request: MarkdownWorkerRequest): void;
	terminate(): void;
	onmessage: ((event: { data: MarkdownWorkerReply }) => void) | null;
	onerror: ((event: unknown) => void) | null;
}

let workerFactory: (() => MarkdownWorkerLike) | undefined = defaultWorkerFactory;

function defaultWorkerFactory(): MarkdownWorkerLike {
	return new Worker(MARKDOWN_WORKER_ROUTE) as MarkdownWorkerLike;
}

/** Replaces how the worker starts (undefined: none, so every render stays on the page's thread); drops the running one. */
export function setMarkdownWorkerFactory(factory: (() => MarkdownWorkerLike) | undefined): void {
	workerFactory = factory;
	shared?.dispose();
	shared = undefined;
	broken = false;
}

/** Whether `source` is worth a worker round trip and one can run here. */
export function shouldOffloadMarkdown(source: string): boolean {
	return (
		source.length >= OFFLOAD_MIN_CHARS &&
		!broken &&
		workerFactory !== undefined &&
		(workerFactory !== defaultWorkerFactory ||
			(typeof Worker === "function" &&
				typeof location !== "undefined" &&
				(location.protocol === "http:" || location.protocol === "https:")))
	);
}

interface Pending extends MarkdownWorkerRequest {
	resolve: (value: ParsedMarkdown) => void;
	reject: (reason: Error) => void;
}

/** A single parser works in order. Keep one latest request per view on the page so superseded
 * messages never accumulate in the worker queue. A cancelled parse may still reply. */
class MarkdownWorkerClient {
	private nextId = 0;
	private readonly pending = new Map<string, Pending>();
	private active: { key: string; id: number; source: string; timer: ReturnType<typeof setTimeout> } | undefined;

	private readonly worker: MarkdownWorkerLike;

	constructor(worker: MarkdownWorkerLike) {
		this.worker = worker;
		worker.onmessage = ({ data }) => {
			if (this.active?.id !== data.id) return;
			const { source, timer } = this.active;
			clearTimeout(timer);
			this.active = undefined;
			// Parsing depends only on source. Readers sanitize into independent DOM trees.
			for (const [key, entry] of this.pending) {
				if (entry.source !== source) continue;
				this.pending.delete(key);
				if ("error" in data) entry.reject(new Error(data.error));
				else entry.resolve(data.parsed);
			}
			this.dispatch();
		};
		worker.onerror = () => this.fail();
	}

	parse(key: string, source: string): { result: Promise<ParsedMarkdown>; cancel: () => void } {
		const id = this.nextId++;
		const result = new Promise<ParsedMarkdown>((resolve, reject) => {
			this.pending.get(key)?.reject(new MarkdownCancelled());
			// A busy view yields to other views that have been waiting for the worker.
			if (this.active?.key === key) this.pending.delete(key);
			this.pending.set(key, { id, source, resolve, reject });
		});
		this.dispatch();
		return {
			result,
			cancel: () => {
				const entry = this.pending.get(key);
				if (entry?.id !== id) return;
				this.pending.delete(key);
				entry.reject(new MarkdownCancelled());
			},
		};
	}

	private dispatch(): void {
		if (this.active) return;
		const next = this.pending.entries().next();
		if (next.done) return;
		const [key, { id, source }] = next.value;
		// A silent worker would otherwise block every other view indefinitely.
		const timer = setTimeout(() => this.fail(), 15000);
		this.active = { key, id, source, timer };
		try {
			this.worker.postMessage({ id, source });
		} catch {
			this.fail();
		}
	}

	private fail(): void {
		if (shared === this) {
			broken = true;
			shared = undefined;
		}
		this.dispose();
	}

	dispose(): void {
		clearTimeout(this.active?.timer);
		this.active = undefined;
		for (const entry of this.pending.values()) entry.reject(new Error("The Markdown worker stopped"));
		this.pending.clear();
		this.worker.onmessage = null;
		this.worker.onerror = null;
		this.worker.terminate();
	}
}

/** The rejection of a request that a newer one for the same key, or its owner, replaced. */
export class MarkdownCancelled extends Error {
	constructor() {
		super("Markdown render cancelled");
	}
}

let shared: MarkdownWorkerClient | undefined;
let broken = false;

/**
 * Parse and highlight `source` in the worker, then sanitize on this thread (the sanitizer needs the DOM). Rejects with
 * `MarkdownCancelled` when a newer request for `key` or `cancel` replaced it; any other rejection means the caller
 * should render on this thread. Starting a worker that cannot start rejects the same way.
 */
export function sanitizeMarkdownOffThread(
	key: string,
	source: string,
): { result: Promise<DocumentFragment>; cancel: () => void } {
	try {
		if (!shared) {
			if (!workerFactory) throw new Error("No Markdown worker");
			shared = new MarkdownWorkerClient(workerFactory());
		}
	} catch (error) {
		broken = true;
		return { result: Promise.reject(error instanceof Error ? error : new Error(String(error))), cancel: () => {} };
	}
	const { result, cancel } = shared.parse(key, source);
	return { result: result.then((parsed) => sanitizeMarkdownHtml(parsed.html, parsed.highlights)), cancel };
}

/** What a render on this thread gives, for text the worker could not take. */
export { parseMarkdown };

const HLJS_ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#x27;": "'",
	"&#39;": "'",
};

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
export function sanitizeMarkdownHtml(html: string, highlights?: Record<string, string>): DocumentFragment {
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
		if (!language) continue;
		const source = code.textContent ?? "";
		const highlighted = highlights?.[highlightKey(language, source)] ?? highlightCode(source, language);
		if (highlighted === undefined) continue;
		code.replaceChildren(highlightedFragment(code.ownerDocument, highlighted));
	}
	return fragment;
}
