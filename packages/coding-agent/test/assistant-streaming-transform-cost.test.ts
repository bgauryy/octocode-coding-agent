/**
 * A streaming reply runs its Markdown transformers (backlog item titles, Mermaid) on the lines added since the last
 * frame, not on the whole reply every frame: the text they process grows with the reply, not with its square. What it
 * draws is the same as transforming the whole reply at once.
 */
import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as ItemTitles from "../src/octocode/render/item-titles.ts";

const processed = vi.hoisted(() => ({ chars: 0 }));
vi.mock("../src/octocode/render/item-titles.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof ItemTitles>();
	return {
		...actual,
		withItemTitlesInMarkdown: (markdown: string, titleOf: (ref: string) => string | undefined) => {
			processed.chars += markdown.length;
			return actual.withItemTitlesInMarkdown(markdown, titleOf);
		},
	};
});

import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { createMermaidMarkdownTransformer } from "../src/modes/interactive/components/mermaid.ts";
import { getMarkdownTransformers } from "../src/modes/interactive/interactive-mode/display.ts";
import { setItemTitles } from "../src/octocode/render/item-titles.ts";
import { initTheme } from "../src/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function message(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

const transformers = () =>
	getMarkdownTransformers({
		mermaidMarkdownTransformer: createMermaidMarkdownTransformer({ getMode: () => "final" }),
	} as never);

/** A long reply: B12 at its first mention, again later, and inside a fenced block; a Mermaid fence too. */
const LINES = Array.from({ length: 240 }, (_, i) => {
	if (i === 3) return "B12 is the item this reply is about.";
	if (i === 100) return "```";
	if (i === 101) return "B12 in a log line stays as written";
	if (i === 102) return "```";
	if (i === 150) return "```mermaid";
	if (i === 151) return "graph TD; A-->B";
	if (i === 152) return "```";
	return i % 7 === 0 ? `Line ${i} mentions B12 again and B5 once.` : `Line ${i} of a reply that streams in.`;
});
const FULL = LINES.join("\n");

beforeAll(() => initTheme("dark"));
afterEach(() => setItemTitles(new Map()));

describe("a streaming reply's Markdown transform", () => {
	it("processes the text once as it grows, and draws what a whole-reply transform draws", () => {
		setItemTitles(new Map([["B12", "Streaming cost"]]));
		const streamed = new AssistantMessageComponent(undefined, false, undefined, 1, transformers());
		let rows: string[] = [];
		processed.chars = 0;
		// Deltas of half a line: every frame has an unfinished last line.
		for (let end = 1; end <= FULL.length; end += 19) {
			streamed.updateContent(message(FULL.slice(0, end)), true);
			rows = streamed.render(80);
		}
		streamed.updateContent(message(FULL), true);
		rows = streamed.render(80);
		expect(processed.chars).toBeLessThanOrEqual(3 * FULL.length);

		const whole = new AssistantMessageComponent(undefined, false, undefined, 1, transformers());
		whole.updateContent(message(FULL), true);
		expect(rows).toEqual(whole.render(80));
		const shown = stripAnsi(rows.join("\n"));
		expect(shown.split("B12 “Streaming cost”").length - 1).toBe(1);
		expect(shown).toContain("B12 in a log line stays as written");
	});
});
