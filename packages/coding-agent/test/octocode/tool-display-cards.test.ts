/**
 * What the host sends for a tool card, end to end: each tool's recorded display, the failure row of a display that
 * throws, the per-query reason list, and a real subagent display. With `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` the
 * subagent display is written to `crates/octocode-tui/fixtures/cards/`, where the Rust client draws it
 * (`ui/cells/tool.rs`); otherwise the file must match.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolDisplayText, type ToolDisplay } from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import { buildToolDisplay } from "../../src/core/application/transcript-display.ts";
import { codemodeDisplay } from "../../src/octocode/native/tools/codemode/tool.ts";
import { agentTaskDisplay } from "../../src/octocode/subagents/display.ts";
import type { RunDetails } from "../../src/octocode/subagents/run-types.ts";
import { registerSendMessageTool } from "../../src/octocode/team/tools/messages.ts";
import type { ToolDisplayFunction } from "../../src/core/features/types.ts";
import { reasonListBlock } from "../../src/octocode/ui/reason-row.ts";
import { octocodeToolDisplay } from "../../src/octocode/ui/tool-display.ts";

const CARDS = join(dirname(fileURLToPath(import.meta.url)), "../../../../crates/octocode-tui/fixtures/cards");
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });

/** Writes `name` under `UPDATE`, else requires it to equal `value`. */
function card(name: string, value: unknown): void {
	const path = join(CARDS, name);
	const body = `${JSON.stringify(value, null, 2)}\n`;
	if (UPDATE) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, body);
		return;
	}
	expect(existsSync(path), `${name} is missing: run with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`).toBe(true);
	expect(readFileSync(path, "utf8")).toBe(body);
}

describe("a display that throws", () => {
	const input = { toolName: "web", args: {}, result: text("page"), text: "page", status: "completed" as const };

	it("shows the generic card under a failed outcome naming the error", () => {
		const display = buildToolDisplay(() => {
			throw new Error("old shape");
		}, input);
		expect(display.title).toBe("web");
		expect(display.blocks).toEqual([{ type: "text", text: "page" }]);
		// The call succeeded: only its display failed, so the light keeps the call's own state.
		expect(display.state).toBeUndefined();
		expect(display.outcome).toEqual({
			text: "web display failed: Error: old shape · showing plain output",
			tone: "error",
		});
	});

	it("keeps the error to one sanitized line of 200 characters, and names no plain output when there is none", () => {
		const display = buildToolDisplay(
			() => {
				throw new Error(`bad\u001b[31m shape\nsecond line ${"x".repeat(400)}`);
			},
			{ ...input, text: "" },
		);
		const outcome = display.outcome?.text ?? "";
		expect(outcome).not.toContain("\u001b");
		expect(outcome).not.toContain("second line");
		expect(outcome).not.toContain("showing plain output");
		expect(outcome.length).toBeLessThanOrEqual("web display failed: ".length + 200);
	});
});

describe("per-query reasons", () => {
	const args = {
		reason: "Find the callers",
		queries: [
			{ mainGoal: "Where is the loop", reasoning: "it decides retries" },
			{ mainGoal: "Who calls it" },
			{ mainGoal: "What tests pin it" },
			{ mainGoal: "What docs mention it" },
		],
	};

	it("lists every numbered query, its reasoning as the detail", () => {
		const block = reasonListBlock("localSearch", { queries: args.queries });
		expect(block).toMatchObject({ type: "list" });
		const items = block && block.type === "list" ? (block as { items: unknown[] }).items : [];
		expect(items).toEqual([
			{ text: "1 · Where is the loop", detail: "it decides retries" },
			{ text: "2 · Who calls it" },
			{ text: "3 · What tests pin it" },
			{ text: "4 · What docs mention it" },
		]);
		expect(block?.text.split("\n")[0]).toBe("↳ 1 · Where is the loop · it decides retries");
	});

	it("is put first in the preface of the call's display, and absent for a single plain reason", () => {
		const many = octocodeToolDisplay("localSearch")({
			toolName: "localSearch",
			args: { queries: args.queries },
			result: text("x") as never,
			status: "completed",
		});
		expect(many.preface?.[0]).toMatchObject({ type: "list" });
		const one = octocodeToolDisplay("file")({
			toolName: "file",
			args: { reason: "Read the config before editing it", queries: [{ type: "read", path: "a.ts" }] },
			result: text("x") as never,
			status: "completed",
		});
		expect(one.preface).toBeUndefined();
		expect(one.reason).toBe("Read the config before editing it");
	});

	it("gives a lone goal its line when the one-line reason does not state it", () => {
		// An MCP call's one-line reason comes from its result only; the goal in its arguments still has a reason row.
		const display = octocodeToolDisplay("mcp__docs__search")({
			toolName: "mcp__docs__search",
			args: { mainGoal: "Find the retry docs" },
			result: text("x") as never,
			status: "completed",
		});
		expect(display.reason).toBeUndefined();
		expect(display.preface?.[0]).toMatchObject({ type: "list", items: [{ text: "Find the retry docs" }] });
	});

	it("leads an agent's expanded list with its whole goal when the title cut it", () => {
		const goal = `Audit ${"every public entry point ".repeat(5)}`.trim();
		const block = reasonListBlock("agent", { goal, reason: "Needs a second pair of eyes" });
		const items = block && block.type === "list" ? (block as { items: { text: string; tone?: string }[] }).items : [];
		expect(items[0]).toEqual({ text: goal, tone: "muted" });
	});
});

describe("native tool cards", () => {
	it("codemode: the first line of the script as the label, the status line as the outcome", () => {
		const display = codemodeDisplay({
			toolName: "codemode",
			args: { code: "\n  const files = await fs.list('.');\n  return files.length;" },
			result: text("Script completed in 12 ms (1 call)\nReturned:\n3") as never,
			status: "completed",
		});
		expect(display).toMatchObject({
			title: "Codemode",
			summary: "const files = await fs.list('.');",
			kind: "execute",
			outcome: { text: "Script completed in 12 ms (1 call)" },
			blocks: [{ type: "text", text: "Returned:\n3" }],
		});
	});

	it("codemode: a failed script is an error outcome", () => {
		const display = codemodeDisplay({
			toolName: "codemode",
			args: { code: "throw new Error('x')" },
			result: text("Script failed in 3 ms (0 calls)\nError: x") as never,
			status: "failed",
		});
		expect(display.outcome).toEqual({ text: "Script failed in 3 ms (0 calls)", tone: "error" });
	});

	/** The `display()` the registered `sendMessage` tool carries; registering touches neither the team nor the host. */
	function sendDisplay(): ToolDisplayFunction {
		let display: ToolDisplayFunction | undefined;
		registerSendMessageTool({} as never, {} as never, (tool) => {
			display = (tool as { display?: ToolDisplayFunction }).display;
		});
		if (!display) throw new Error("sendMessage registered no display");
		return display;
	}

	it("sendMessage: Send(you → recipient) over the message, the queued id as the outcome", () => {
		const display = sendDisplay()({
			toolName: "sendMessage",
			args: { to: "kraken", message: "Check the retry loop" },
			result: { content: [{ type: "text", text: "Queued #42" }], details: { id: 42, to: ["kraken"] } } as never,
			status: "completed",
		});
		expect(display).toMatchObject({
			title: "Send",
			kind: "agent",
			outcome: { text: "#42 queued" },
			blocks: [{ type: "text", text: "Check the retry loop" }],
		});
		expect(display.summary?.startsWith("you → kraken")).toBe(true);
	});

	it("sendMessage: a refused send reads as an error outcome with its text", () => {
		const display = sendDisplay()({
			toolName: "sendMessage",
			args: { to: "kraken", message: "x" },
			result: { content: [{ type: "text", text: "to is empty; nothing was sent." }], details: {} } as never,
			status: "failed",
		});
		expect(display.outcome).toEqual({ text: "to is empty; nothing was sent.", tone: "error" });
	});
});

describe("a subagent card", () => {
	const details: RunDetails = {
		id: "jolly-reef",
		profile: "explorer",
		goal: "Audit the retry loop",
		toolCalls: 4,
		denied: 2,
		activity: [],
		input: 12_000,
		cacheRead: 9_000,
		output: 2_000,
		cost: 0.12,
		unpriced: false,
		startedAt: 1_700_000_000_000,
		status: "done",
		model: "anthropic/claude-sonnet",
		compactions: { done: 1, aborted: 0, failed: 0, tokensBefore: 150_000, tokensAfter: 32_000 },
		notices: { kept: [{ level: "warning", text: "mcp server slow", count: 1 }], more: 0 },
		session: { id: "jolly-reef", file: "/tmp/jolly-reef.jsonl" },
	};

	it("reads Agent(goal · model) over the prompt, then the done line, report and stats", () => {
		const display = agentTaskDisplay({
			toolName: "agent",
			args: {
				goal: "Audit the retry loop",
				task: "Read the loop and list its retry rules.",
				model: "anthropic/claude-sonnet",
			},
			result: { content: [{ type: "text", text: "done\nThe loop retries 3 times." }], details } as never,
			status: "completed",
		});
		expect(display.title).toBe("Agent");
		expect(display.summary).toBe("Audit the retry loop · claude-sonnet");
		expect(display.outcome?.text).toBe("Done · jolly-reef · 4 tool calls · 2 denied");
		expect(display.preface).toEqual([{ type: "markdown", text: "Read the loop and list its retry rules." }]);
		expect(toolDisplayText(display)).toContain("The loop retries 3 times.");
		card("subagent-done.json", display satisfies ToolDisplay);
	});
});
