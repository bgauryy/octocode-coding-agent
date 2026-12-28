import { describe, expect, it } from "vitest";
import { renderPrompt, type TemplateValues } from "../../src/core/prompt-template.ts";

/**
 * A notice tells the model whether its arrival changes what the user sees: an FYI says to write nothing unless it changes
 * the plan, and a monitor nudge says to tell the user only when a decision is needed. The notice ends with that, so the
 * model's last read instruction is the expectation.
 */

const SILENT = /\b(text unless it changes|write no text|no action|act only)\b/i;
const DECISION = /tell the user only if a decision is needed\.$/i;

const fyi: Array<[string, TemplateValues]> = [
	["notices/mail/no-reply-needed.md", {}],
	[
		"notices/monitor/context-usage.md",
		{ used: 1, limit: 2, percent: 50, left: 1, window: 2, compactHint: true, fileHint: true },
	],
	["notices/compaction/restored-skills.md", {}],
	["notices/backlog-events.md", { resync: false, events: "B1 closed" }],
];
const decision: Array<[string, TemplateValues]> = [
	["notices/monitor/idle-item.md", { ref: "B1" }],
	["notices/monitor/stalled-item.md", { ref: "B1", agent: "a", minutes: 9 }],
];

describe("notice texts end with whether a reply is expected", () => {
	it.each(fyi)("%s says to write nothing unless it changes the plan", (file, vars) => {
		const text = renderPrompt(file, vars).trim();
		expect(text.split(/(?<=[.)])\s+/).at(-1)).toMatch(SILENT);
	});
	it.each(decision)("%s says to tell the user only if a decision is needed", (file, vars) => {
		expect(renderPrompt(file, vars).trim()).toMatch(DECISION);
	});
});
