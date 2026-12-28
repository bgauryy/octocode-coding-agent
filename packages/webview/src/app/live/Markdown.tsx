import { Lexer, marked, Parser, type Token, type TokensList } from "marked";
import { createElement, Fragment, memo, type ReactNode, useContext, useEffect, useId, useMemo, useState } from "react";
import {
	codeLanguage,
	MARKDOWN_TAGS,
	MarkdownCancelled,
	markdownOptions,
	sanitizeMarkdown,
	sanitizeMarkdownHtml,
	sanitizeMarkdownOffThread,
	shouldOffloadMarkdown,
} from "../../markdown.ts";
import { EvidenceContext, linkAnchors } from "./evidence.tsx";
import { useCopy } from "../hooks.ts";
import { CheckIcon, CodeIcon, CopyIcon, WrapIcon } from "../ui/icons.tsx";
import { Button, cx } from "../ui/primitives.tsx";

const TAGS = new Set<string>(MARKDOWN_TAGS);
const ATTRIBUTES: Record<string, string> = {
	href: "href",
	title: "title",
	class: "className",
	start: "start",
	target: "target",
	rel: "rel",
};

/** How a reader of whole documents extends the renderer: fenced blocks of a language and plain text can be replaced. */
export interface MarkdownHooks {
	/** A node for a fenced block of `language`, or undefined to keep the ordinary code block. */
	code?: (language: string, source: string, key: string) => ReactNode | undefined;
	/** The nodes shown for text outside code and links. */
	text?: (text: string) => ReactNode;
}

/**
 * Convert the sanitized fragment to React elements. The tag and attribute allowlists apply again here, so nothing the
 * sanitizer missed can reach the DOM; code blocks become components with their own controls.
 */
function toReact(
	nodes: NodeListOf<ChildNode> | ChildNode[],
	path = "",
	hooks?: MarkdownHooks,
	literal = false,
): ReactNode[] {
	const out: ReactNode[] = [];
	for (const [i, node] of [...nodes].entries()) {
		const key = `${path}${i}`;
		if (node.nodeType === Node.TEXT_NODE) {
			out.push(
				hooks?.text && !literal ? (
					<Fragment key={key}>{hooks.text(node.textContent ?? "")}</Fragment>
				) : (
					node.textContent
				),
			);
			continue;
		}
		if (!(node instanceof Element)) continue;
		const tag = node.tagName.toLowerCase();
		if (!TAGS.has(tag)) {
			out.push(<Fragment key={key}>{toReact(node.childNodes, `${key}.`, hooks, literal)}</Fragment>);
			continue;
		}
		const code = tag === "pre" ? node.querySelector(":scope > code") : null;
		if (code) {
			const language = codeLanguage(code);
			const custom = language ? hooks?.code?.(language, code.textContent ?? "", key) : undefined;
			if (custom !== undefined) {
				out.push(custom);
				continue;
			}
			out.push(
				<CodeBlock key={key} language={codeLanguage(code)} source={code.textContent ?? ""}>
					{toReact(code.childNodes, `${key}.`, undefined, true)}
				</CodeBlock>,
			);
			continue;
		}
		const props: Record<string, string> = { key };
		for (const attribute of node.attributes) {
			const name = ATTRIBUTES[attribute.name];
			if (name) props[name] = attribute.value;
		}
		const inner = literal || tag === "a" || tag === "code";
		out.push(
			createElement(
				tag,
				props,
				...(tag === "br" || tag === "hr" ? [] : toReact(node.childNodes, `${key}.`, hooks, inner)),
			),
		);
	}
	return out;
}

/** Sanitized Markdown as React elements; the text is shown as plain text when it cannot be parsed. */
export function renderMarkdown(text: string, hooks?: MarkdownHooks): ReactNode[] {
	try {
		return toReact(sanitizeMarkdown(text).childNodes, "", hooks);
	} catch {
		return [text];
	}
}

interface Block {
	/** Where the block starts in the text. */
	start: number;
	token: Token;
	nodes: ReactNode;
}

/**
 * Renders a growing text block by block, so a streamed answer costs its new text, not its whole length, per update.
 * Text that extends the previous text is read again from the second-to-last of its non-blank blocks: an earlier block
 * ended before a whole line of the next one, so nothing appended can change it. A link definition (it applies to the
 * whole text), raw HTML (its tags can span blocks) or text whose tokens do not follow it is rendered whole, as
 * `renderMarkdown` does; both ways give the same elements.
 */
class MarkdownBlocks {
	private source = "";
	private hooks: MarkdownHooks | undefined;
	/** Empty while the text renders whole. */
	private blocks: Block[] = [];

	render(source: string, hooks?: MarkdownHooks): ReactNode[] {
		try {
			return this.renderBlocks(source, hooks);
		} catch {
			this.blocks = [];
			return [source];
		}
	}

	private renderBlocks(source: string, hooks: MarkdownHooks | undefined): ReactNode[] {
		const extended =
			this.blocks.length > 0 &&
			hooks?.text === this.hooks?.text &&
			hooks?.code === this.hooks?.code &&
			source.startsWith(this.source);
		let keep = extended ? this.blocks.length : 0;
		for (let open = 0; keep > 0 && open < 2;) if (this.blocks[--keep].token.type !== "space") open++;
		const start = keep < this.blocks.length ? this.blocks[keep].start : source.length;
		const options = markdownOptions();
		const tail = keep > 0 ? source.slice(start) : source;
		const tokens = new Lexer(options).lex(tail);
		// Blocks are reused only within the same text and hooks.
		const previous = extended ? this.blocks : [];
		this.source = source;
		this.hooks = hooks;
		this.blocks = [];
		if (!splittable(tokens, tail)) {
			const whole = keep > 0 ? new Lexer(options).lex(source) : tokens;
			return toReact(sanitizeMarkdownHtml(Parser.parse(whole, options)).childNodes, "", hooks);
		}
		const blocks = previous.slice(0, keep);
		let offset = keep > 0 ? start : 0;
		for (const token of tokens) {
			const index = blocks.length;
			const old = previous[index];
			blocks.push(
				old && old.start === offset && old.token.type === token.type && old.token.raw === token.raw
					? old
					: {
							start: offset,
							token,
							nodes: (
								<Fragment key={`b${index}`}>
									{toReact(sanitizeMarkdownHtml(Parser.parse([token], options)).childNodes, `${index}.`, hooks)}
								</Fragment>
							),
						},
			);
			offset += token.raw.length;
		}
		this.blocks = blocks;
		return blocks.map((block) => block.nodes);
	}
}

/**
 * Whether rendering the tokens one by one gives what rendering them together does, and each block knows where it starts:
 * the tokens follow the text, no link definition reaches across blocks, and no raw HTML can open in one block and
 * close in another.
 */
function splittable(tokens: TokensList, source: string): boolean {
	if (Object.keys(tokens.links).length > 0) return false;
	let covered = 0;
	for (const [index, token] of tokens.entries()) {
		if (token.type === "text" || token.type === "def") return false;
		// The lexer may normalize the end of the text (an empty list item's space) in the last token; the next text
		// restarts at or before it, so only the earlier blocks need their exact place.
		if (index < tokens.length - 1 && !source.startsWith(token.raw, covered)) return false;
		covered += token.raw.length;
	}
	let html = false;
	void marked.walkTokens(tokens, (token) => {
		if (token.type === "html") html = true;
	});
	return !html;
}

/** Mount only for large messages. Unmounting releases the last formatted reply and cancels pending work. */
function OffThreadMarkdown({ source, hooks }: { source: string; hooks: MarkdownHooks | undefined }) {
	const key = useId();
	const [rendered, setRendered] = useState<{ source: string; hooks: MarkdownHooks | undefined; nodes: ReactNode[] }>();
	useEffect(() => {
		const { result, cancel } = sanitizeMarkdownOffThread(key, source);
		let live = true;
		result.then(
			(fragment) => {
				if (live) setRendered({ source, hooks, nodes: toReact(fragment.childNodes, "", hooks) });
			},
			(error: unknown) => {
				if (!live || error instanceof MarkdownCancelled) return;
				setRendered({ source, hooks, nodes: renderMarkdown(source, hooks) });
			},
		);
		return () => {
			live = false;
			cancel();
		};
	}, [key, source, hooks]);
	// A replacement must not display the previous answer. Appended text stays visible as
	// escaped React text until the worker returns the formatted version.
	if (!rendered || rendered.hooks !== hooks || !source.startsWith(rendered.source)) return [source];
	if (source === rendered.source) return rendered.nodes;
	return [
		...rendered.nodes,
		<span key="pending-tail" style={{ whiteSpace: "pre-wrap" }}>
			{source.slice(rendered.source.length)}
		</span>,
	];
}

/** One short line with no Markdown syntax reads the same either way, so it skips the source and copy controls. */
function isPlainLine(text: string): boolean {
	return text.length <= 200 && !/[\n*_`#[\]>|~-]/.test(text);
}

/** Rendered Markdown with a source toggle; parsing reruns only when the text changes, and only for its changed blocks. */
export const Markdown = memo(function Markdown({
	text,
	decorate,
}: {
	text: string;
	/** Rewrites the Markdown for display only; the source view and Copy keep `text`. */
	decorate?: (markdown: string) => string;
}) {
	const [showSource, setShowSource] = useState(false);
	const [copied, copy] = useCopy(text);
	const evidence = useContext(EvidenceContext);
	// One renderer per view: a streamed answer extends its text, and only its newest blocks are parsed again.
	const [blocks] = useState(() => new MarkdownBlocks());
	const source = useMemo(() => (decorate ? decorate(text) : text), [text, decorate]);
	const hooks = useMemo(() => (evidence ? { text: linkAnchors } : undefined), [evidence]);
	const offload = shouldOffloadMarkdown(source);
	const content = useMemo(() => (offload ? [] : blocks.render(source, hooks)), [blocks, source, hooks, offload]);
	const shown = offload ? <OffThreadMarkdown source={source} hooks={hooks} /> : content;
	if (isPlainLine(text))
		return (
			<div className="markdown-view">
				<div className="markdown-body">{shown}</div>
			</div>
		);
	return (
		<div className="markdown-view">
			<div className="markdown-toolbar">
				<Button
					size="sm"
					variant="ghost"
					icon={<CodeIcon />}
					aria-pressed={showSource}
					onClick={() => setShowSource((value) => !value)}
				>
					{showSource ? "View Markdown" : "View source"}
				</Button>
				<Button size="sm" variant="ghost" icon={copied === "copied" ? <CheckIcon /> : <CopyIcon />} onClick={copy}>
					{copied === "copied"
						? "Copied"
						: copied === "failed"
							? "Copy unavailable — select the text"
							: "Copy Markdown"}
				</Button>
			</div>
			<div className="markdown-body" hidden={showSource}>
				{shown}
			</div>
			<pre className="markdown-source" hidden={!showSource}>
				{text}
			</pre>
		</div>
	);
});

function CodeBlock({ language, source, children }: { language?: string; source: string; children: ReactNode }) {
	const [wrap, setWrap] = useState(false);
	const [copied, copy] = useCopy(source);
	const lines = source.trimEnd().split("\n").length;
	return (
		<div className="code-view">
			<div className="code-toolbar">
				<span className="code-language">
					{language ?? "text"} · {lines} {lines === 1 ? "line" : "lines"}
				</span>
				<Button
					size="sm"
					variant="ghost"
					icon={<WrapIcon />}
					aria-pressed={wrap}
					onClick={() => setWrap((value) => !value)}
				>
					Wrap code
				</Button>
				<Button size="sm" variant="ghost" icon={copied === "copied" ? <CheckIcon /> : <CopyIcon />} onClick={copy}>
					{copied === "copied" ? "Copied" : copied === "failed" ? "Copy unavailable — select the text" : "Copy code"}
				</Button>
			</div>
			<pre className={cx(wrap && "wrap-code")}>
				<code className={language ? `language-${language}` : undefined}>{children}</code>
			</pre>
		</div>
	);
}
