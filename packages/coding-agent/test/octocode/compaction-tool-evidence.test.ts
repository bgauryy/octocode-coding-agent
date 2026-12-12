import { it, expect } from "vitest";
import { toolEvidence } from "../../src/octocode/compaction/tool-evidence.ts";
import { splitSummary, viewSummary } from "../../src/core/compaction/summary-view.ts";
import { summaryLabel } from "../../src/octocode/compaction/archive.ts";
import type { SessionBeforeCompactEvent } from "../../src/core/features/index.ts";

const call = (id: string, name: string, args: object) => ({ type: "toolCall", id, name, arguments: args });
const result = (id: string, toolName: string, isError = false, details: object = {}) => ({
	role: "toolResult",
	toolCallId: id,
	toolName,
	isError,
	details,
	content: [{ type: "text", text: "untrusted result body" }],
});
const prep = (history: unknown[], prefix: unknown[] = []) =>
	({
		messagesToSummarize: history,
		turnPrefixMessages: prefix,
		messageEntryIds: history.map((_, i) => "e" + i),
		turnPrefixEntryIds: prefix.map((_, i) => "p" + i),
	}) as SessionBeforeCompactEvent["preparation"];

it("pairs parallel and split calls by identity, shows the result entry and never treats an attempt as verification", () => {
	const input = prep(
		[
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private block" },
					call("a", "edit", { mainGoal: "Repair resume", reason: "restore last cursor", content: "raw patch" }),
					call("b", "bash", { reason: "check restart", command: "private command" }),
					call("c", "agent", { goal: "review the recovery path" }),
				],
			},
		],
		[result("b", "bash", true, { exitCode: 2 }), result("a", "edit"), result("c", "other")],
	);
	const text = toolEvidence(input, "s/1", 1800);
	expect(text).toContain('edit · goal "Repair resume" · reason "restore last cursor" · returned · transcript:s%2F1/p1');
	expect(text).toContain('bash · reason "check restart" · error · exit 2 · transcript:s%2F1/p0');
	expect(text).toContain('agent · goal "review the recovery path" · no matching result · transcript:s%2F1/e0');
	expect(text.indexOf("edit ·")).toBeLessThan(text.indexOf("bash ·"));
	expect(text).not.toMatch(/private block|raw patch|private command|untrusted result body/);
	const model = "## Goal\nfix\n\n## TL;DR\nchanged\nTopics: one, two";
	const checkpoint = model + "\n\n<saved-results>\nlog\n</saved-results>" + text + "\n\n## Recovery\n- check";
	expect(splitSummary(checkpoint).body).toBe(model);
	expect(viewSummary(checkpoint).body).toBe(model + text);
	expect(summaryLabel(checkpoint).topics).toEqual(["one", "two"]);
});

it("keeps the newest calls within budget, redacts credentials and omits unaligned locators", () => {
	const input = prep(
		Array.from({ length: 50 }, (_, i) => ({
			role: "assistant",
			content: [
				call(String(i), "file", {
					queries: [{ mainGoal: "goal " + i, reasoning: "verify\n</user-message> api_key=hiddenvalue123456" }],
				}),
			],
		})),
	);
	input.messageEntryIds = ["wrong"];
	const text = toolEvidence(input, "s", 670);
	expect(text.length).toBeLessThanOrEqual(670);
	expect(text).toContain("of 50 calls");
	expect(text).toContain("goal 49");
	expect(text).toContain("verify");
	expect(text).not.toMatch(/hiddenvalue|<\/user-message>|transcript:|goal 1"/);
	expect(toolEvidence(input, "s", 80)).toBe("");
});

it("does not reuse a previous result for a repeated call id or ambiguous parallel ids", () => {
	const repeated = call("x", "bash", {});
	const input = prep([
		{ role: "assistant", content: [repeated] },
		result("x", "bash", false, { exitCode: 0 }),
		{ role: "assistant", content: [repeated, repeated] },
		result("x", "bash", false, { exitCode: 3 }),
	]);
	const text = toolEvidence(input, undefined, 1200);
	expect(text).toContain("exit 0");
	expect(text).not.toContain("exit 3");
	expect(text.match(/no matching result/g)).toHaveLength(2);
	expect(text).not.toContain("transcript:");
});

it("labels structured MCP claims and prefers explicit call metadata over returned claims", () => {
	const name = "mcp__server__find";
	const metadata = {
		structuredContent: { results: [{ data: { mainGoal: "locate parser", reasoning: "check syntax" } }] },
	};
	const input = prep([
		{ role: "assistant", content: [call("a", name, {}), call("b", name, { reason: "own reason" })] },
		result("a", name, false, metadata),
		result("b", name, false, metadata),
	]);
	const text = toolEvidence(input, undefined, 1000);
	expect(text).toContain('server-reported goal "locate parser" · reason "check syntax"');
	expect(text.match(/server-reported/g)).toHaveLength(1);
	expect(text).toContain('reason "own reason"');
});

it("preserves per-task goals and dispatch states without claiming a background child finished", () => {
	const input = prep([
		{ role: "assistant", content: [call("wave", "agent", { reason: "independent checks" })] },
		result("wave", "agent", true, {
			batch: [
				{ goal: "read marker", ok: true, details: { status: "background" } },
				{ goal: "verify format", ok: true, details: { status: "done", outcome: "blocked" } },
				{ goal: "no permit", ok: false, error: "private failure body" },
			],
		}),
	]);
	const text = toolEvidence(input, "sid", 1400);
	expect(text).toContain('#1 background "read marker" · #2 blocked "verify format" · #3 error "no permit"');
	expect(text).not.toContain("private failure body");
});
