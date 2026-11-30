/** @vitest-environment jsdom */
import { render } from "@testing-library/react";
import { Lexer } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown, renderMarkdown } from "../src/app/live/Markdown.tsx";

afterEach(() => {
	vi.restoreAllMocks();
});

const block = (i: number) =>
	[
		`## Section ${i}`,
		`Paragraph with **bold**, _emphasis_, \`inline code\` and a [link](https://example.com/${i}). ${"Lorem ipsum dolor sit amet. ".repeat(6)}`,
		`- item one ${i}\n- item two with \`code\`\n- item three`,
		"```ts\nexport function add(a: number, b: number): number {\n\tconst total = a + b;\n\treturn total > 100 ? 100 : total;\n}\n```",
		"| col a | col b |\n| --- | --- |\n| 1 | two |\n| 3 | four |",
		"",
	].join("\n\n");
const message = (kb: number) => {
	let text = "";
	for (let i = 0; text.length < kb * 1024; i++) text += block(i);
	return text;
};

/** Markdown whose block boundaries move while it streams: setext and ATX headings, loose and nested lists, fences with
 * blank lines, indented code, a table that gains a row, lazy quotes and an ordered list that starts late. */
const tricky = [
	"Title line\n=====",
	"para one\n# heading after a paragraph\nnot a heading\n#also not",
	"- a\n\n- b\n\n  continued b\n- c\n  - nested\n\n    deeper code",
	"3. three\n4. four\n\n5. five",
	"```js\nconst a = 1;\n\n\nconst b = 2;\n```\nafter fence",
	"    indented code\n\n    more indented",
	"| h1 | h2 |\n| -- | -- |\n| x | y |\nlazy row\n\nplain",
	"> quoted\nlazy continuation\n> > nested quote\n\n***\n\nend with `code` and **bold _mixed_** text",
	"Sub\n---\n\n- [ ] task\n- [x] done\n\n1) paren list\n2) second",
].join("\n\n");

/** Stream `text` into one Markdown view `step` characters at a time; returns the view's container. */
function stream(text: string, step: number, check?: (prefix: string, html: string) => void) {
	const view = render(<Markdown text={text.slice(0, step)} />);
	for (let end = step; end < text.length + step; end += step) {
		const prefix = text.slice(0, Math.min(end, text.length));
		view.rerender(<Markdown text={prefix} />);
		check?.(prefix, body(view.container));
	}
	return view;
}

/** The elements the whole text renders to at once, as one parse of it gives them. */
function fresh(text: string): string {
	const view = render(<div className="markdown-body">{renderMarkdown(text)}</div>);
	const html = view.container.innerHTML;
	view.unmount();
	return html;
}
const body = (container: HTMLElement) => container.querySelector(".markdown-body")?.outerHTML ?? "";

describe("streamed Markdown", () => {
	it("parses a streamed message in time that grows with its length, not its square", () => {
		const original = Lexer.prototype.lex;
		const lexed = (text: string) => {
			let characters = 0;
			const lex = vi.spyOn(Lexer.prototype, "lex").mockImplementation(function (this: Lexer, source: string) {
				characters += source.length;
				return original.call(this, source);
			});
			const view = stream(text, 200);
			view.unmount();
			lex.mockRestore();
			return characters / text.length;
		};
		const small = lexed(message(4));
		const large = lexed(message(16));
		// Re-parsing the whole text per delta makes the characters parsed per character of text grow fourfold here.
		expect(large / small).toBeLessThan(1.5);
	});

	it("renders every streamed prefix exactly as a fresh render of the same text", () => {
		let mismatches = 0;
		const view = stream(tricky, 1, (prefix, html) => {
			if (html !== fresh(prefix)) mismatches++;
		});
		expect(mismatches).toBe(0);
		expect(body(view.container)).toBe(fresh(tricky));
		// A view rendered once with the final text shows the same as the streamed one.
		const once = render(<Markdown text={tricky} />);
		expect(once.container.innerHTML).toBe(view.container.innerHTML);
	}, 60_000);

	it("renders link references and raw HTML defined later in the stream as a fresh render does", () => {
		const text =
			"See [the docs][ref] and <b>bold\n\nnext paragraph\n\n[ref]: https://example.com/docs\n\nmore <i>after</i>";
		let mismatches = 0;
		const view = stream(text, 1, (prefix, html) => {
			if (html !== fresh(prefix)) mismatches++;
		});
		expect(mismatches).toBe(0);
		expect(view.container.querySelector("a")?.getAttribute("href")).toBe("https://example.com/docs");
	}, 60_000);
});
