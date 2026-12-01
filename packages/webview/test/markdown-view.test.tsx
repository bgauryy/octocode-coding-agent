/** @vitest-environment jsdom */
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import { describe, expect, it, vi } from "vitest";
import { Markdown } from "../src/app/live/Markdown.tsx";
import { MAX_HIGHLIGHT_CHARS, MAX_HIGHLIGHT_LINES, sanitizeMarkdown } from "../src/markdown.ts";

describe("Markdown view", () => {
	it("renders a plain one-line answer without source or copy controls", () => {
		render(<Markdown text="All tests pass" />);
		expect(screen.getByText("All tests pass")).toBeInTheDocument();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("renders headings and safe links, opening web links in a new tab and leaving other links inert", () => {
		const { container } = render(
			<Markdown
				text={"## Result\n\n[docs](https://example.com/a) and [bad](javascript:alert(1)) and [local](/api/x)"}
			/>,
		);
		expect(screen.getByRole("heading", { level: 2, name: "Result" })).toBeInTheDocument();
		const docs = screen.getByRole("link", { name: "docs" });
		expect(docs).toHaveAttribute("href", "https://example.com/a");
		expect(docs).toHaveAttribute("target", "_blank");
		expect(docs).toHaveAttribute("rel", "noopener noreferrer");
		expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
		expect(screen.queryByRole("link", { name: "local" })).toBeNull();
		expect(screen.getByText("bad")).toBeInTheDocument();
		expect(container.querySelector("[href^='javascript']")).toBeNull();
	});

	it("never turns a file link into something the page opens: the host's files stay with the terminal", () => {
		const { container } = render(
			<Markdown text={"[a](file:///etc/passwd) [b](file://localhost/etc/hosts#L3) [c](/Users/me/a.ts:3)"} />,
		);
		expect(screen.queryAllByRole("link")).toHaveLength(0);
		expect(container.querySelector("[href]")).toBeNull();
		expect(screen.getByText("a")).toBeInTheDocument();
	});

	it("drops raw HTML elements, event handlers and inline styles from the rendered output", () => {
		const { container } = render(
			<Markdown
				text={
					'# Title\n\n<img src="x" onerror="alert(1)"><script>alert(2)</script><div style="color:red" onclick="x()">kept text</div>'
				}
			/>,
		);
		const body = container.querySelector(".markdown-body")!;
		expect(body.querySelector("img, script, div, [onerror], [onclick], [style]")).toBeNull();
		expect(body.textContent).toContain("kept text");
		expect(body.textContent).not.toContain("alert(2)");
	});

	it("toggles between the rendered view and the literal source", async () => {
		const text = "# Heading\n\n*emphasis*";
		const { container } = render(<Markdown text={text} />);
		const toggle = screen.getByRole("button", { name: "View source" });
		expect(toggle).toHaveAttribute("aria-pressed", "false");
		await userEvent.click(toggle);
		expect(screen.getByRole("button", { name: "View Markdown" })).toHaveAttribute("aria-pressed", "true");
		expect(container.querySelector(".markdown-body")).toHaveAttribute("hidden");
		const source = container.querySelector("pre.markdown-source")!;
		expect(source).not.toHaveAttribute("hidden");
		expect(source.textContent).toBe(text);
	});

	it("labels fenced code with its language and line count, highlights known languages and toggles wrapping", async () => {
		const { container } = render(<Markdown text={"Code:\n\n```typescript\nconst a = 1;\nlet b = 2;\n```"} />);
		const toolbar = container.querySelector(".code-toolbar") as HTMLElement;
		expect(within(toolbar).getByText("typescript · 2 lines")).toBeInTheDocument();
		const code = container.querySelector("pre > code.language-typescript")!;
		expect(code.textContent).toBe("const a = 1;\nlet b = 2;\n");
		expect(code.querySelector("span.hljs-keyword")).not.toBeNull();
		const wrap = within(toolbar).getByRole("button", { name: "Wrap code" });
		await userEvent.click(wrap);
		expect(wrap).toHaveAttribute("aria-pressed", "true");
		expect(code.parentElement).toHaveClass("wrap-code");
	});

	it("labels an undeclared code language as text without highlighting", () => {
		const { container } = render(<Markdown text={"```\n<b>raw</b>\n```"} />);
		expect(screen.getByText("text · 1 line")).toBeInTheDocument();
		const code = container.querySelector("pre > code")!;
		expect(code.className).toBe("");
		expect(code.querySelector("b, span")).toBeNull();
		expect(code.textContent).toBe("<b>raw</b>\n");
	});

	it("copies the original Markdown source to the clipboard", async () => {
		const user = userEvent.setup();
		const text = "# Copy me\n\n- one";
		render(<Markdown text={text} />);
		await user.click(screen.getByRole("button", { name: "Copy Markdown" }));
		expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
		expect(await navigator.clipboard.readText()).toBe(text);
	});

	it("runs DOMPurify once per sanitize pass and preserves literal HTML characters inside highlighted code", () => {
		const sanitizeSpy = vi.spyOn(DOMPurify, "sanitize");
		try {
			const fragment = sanitizeMarkdown(
				'```typescript\nconst tag = \'<img src=x onerror=alert(1)>\' && "ok";\n```\n\n```json\n{"a": 1}\n```',
			);
			expect(sanitizeSpy).toHaveBeenCalledTimes(1);
			expect(fragment.querySelector("img")).toBeNull();
			const firstCode = fragment.querySelector("pre > code.language-typescript")!;
			expect(firstCode.textContent).toBe("const tag = '<img src=x onerror=alert(1)>' && \"ok\";\n");
			expect(firstCode.querySelector("span.hljs-keyword")).not.toBeNull();
		} finally {
			sanitizeSpy.mockRestore();
		}
	});

	it("skips hljs.highlight when a code block exceeds 2,500 lines or 200,000 characters", () => {
		const highlightSpy = vi.spyOn(hljs, "highlight");
		try {
			const manyLines = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, (_, index) => `const x${index} = 1;`).join(
				"\n",
			);
			const byLines = sanitizeMarkdown(`\`\`\`typescript\n${manyLines}\n\`\`\``);
			expect(highlightSpy).not.toHaveBeenCalled();
			const codeByLines = byLines.querySelector("pre > code.language-typescript")!;
			expect(codeByLines.querySelector("span")).toBeNull();
			expect(codeByLines.textContent).toBe(`${manyLines}\n`);

			const hugeSingleLine = `const huge = "${"a".repeat(MAX_HIGHLIGHT_CHARS)}";`;
			const byChars = sanitizeMarkdown(`\`\`\`typescript\n${hugeSingleLine}\n\`\`\``);
			expect(highlightSpy).not.toHaveBeenCalled();
			const codeByChars = byChars.querySelector("pre > code.language-typescript")!;
			expect(codeByChars.querySelector("span")).toBeNull();
			expect(codeByChars.textContent).toBe(`${hugeSingleLine}\n`);
		} finally {
			highlightSpy.mockRestore();
		}
	});
});
