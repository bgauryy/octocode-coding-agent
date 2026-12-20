import { visibleWidth } from "@octocodeai/octocode-tui";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { describe, expect, it } from "vitest";
import type { WorkRow } from "../../src/octocode/shared/running-work.ts";
import { widgetLines } from "../../src/octocode/team/panel/layout.ts";
import { theme } from "./fake-host.ts";

const NOW = 1_000_000_000;
const ME = "sneaky-tide";
const member = (id: string, extra: Partial<Member> = {}): Member => ({
	id,
	role: "implementer",
	pid: process.pid,
	parentId: ME,
	status: "working",
	joinedAt: NOW - 506_000,
	updatedAt: NOW,
	toolCalls: 68,
	input: 280_000,
	cacheRead: 5_400_000,
	output: 60_000,
	cost: 3.34,
	unpriced: false,
	model: "anthropic-custom/claude-opus-5-5:high",
	checkout: "/repo",
	cwd: "/repo",
	...extra,
});
const main = member(ME, { role: "main", parentId: undefined, goal: undefined, cost: 5.5, joinedAt: NOW - 3_600_000 });
const children = [
	member("inky-starfish-2", {
		goal: "B794: testkit guards for context-management flows: clearing, post-compaction restore and summaries",
		activity: "Thinking",
		locks: ["a.ts", "b.ts"],
	}),
	member("zesty-otter-2", {
		goal: "B795: paid (live-model) tests out of every default test script, opt-in test:live only",
		activity: "shell: cd packages/ai && yarn vitest run test/abort.live.test.ts",
		locks: ["packages/ai/test/"],
	}),
	member("cheeky-squid-3", {
		goal: "B796: remove rigid wording tests in every package, assertions on instruction prose",
		status: "idle",
	}),
];
const work: WorkRow[] = [
	{
		kind: "bash",
		id: "bash-28",
		title: "Run every workspace's tests",
		detail: "./test.sh > .octocode/agent/tmp/test.log 2>&1",
		startedAt: NOW - 617_000,
	},
];
const scene = (width: number) => widgetLines([main, ...children], ME, NOW, theme, width, [], 40, [], work, true, "all");

const WIDTHS = [60, 100, 160, 240];
const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
/** An agent's head line: its name ends the line in the narrow form. */
const headOf = (lines: string[], id: string) => lines.find((line) => `${plain(line)} `.includes(` ${id} `))!;
/** The goal as one head line shows it: the text after the name column, before the action. */
const shownGoal = (lines: string[], id: string) => {
	const text = plain(headOf(lines, id));
	const start = text.indexOf("B79");
	return start < 0
		? ""
		: text
				.slice(start)
				.split(/ › | {2,}/)[0]
				.trim();
};
/** The lines that carry cells right-aligned to the edge: detail lines and the work row. */
const edgeLines = (lines: string[]) =>
	lines.filter((line) => /\d+m\d+s$|\$\d|tok|cached|tool calls|locks?$/.test(plain(line).trimEnd()));

describe("agents panel width", () => {
	it("ends every row with right-aligned cells at the terminal's edge, the work row's clock included", () => {
		for (const width of WIDTHS) {
			const lines = scene(width);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const edged = edgeLines(lines);
			// Each child's detail line and the bash row, at least.
			expect(edged.length).toBeGreaterThanOrEqual(children.length + 1);
			for (const line of edged) {
				expect(visibleWidth(line)).toBe(width);
				expect(plain(line).endsWith(" ")).toBe(false);
			}
		}
	});

	it("puts every agent's time and tokens at its head row's edge and keeps detail metrics distinct", () => {
		for (const width of WIDTHS.filter((each) => each >= 100)) {
			const lines = scene(width).map(plain);
			// This session's row has no role and no clock; at NOW=506_000 (step 4216 -> 4216 % 4 === 1), SPINNER.phase is `◓`.
			expect(headOf(lines, ME)).toBe(" 🦑 sneaky-tide ◓");
			for (const child of children) {
				const at = lines.indexOf(headOf(lines, child.id));
				// Contract: the head's stats are time, tokens and cost; the role is a plain column.
				expect(lines[at]).toMatch(
					child.status === "idle" ? / {2}idle · 60k tok · ≈\$3\.34$/ : / {2}8m26s · 60k tok · ≈\$3\.34$/,
				);
				expect(lines[at]).toContain(" implementer ");
				expect(lines[at]).not.toMatch(/\[implementer\]|cached/);
				// Model and cache cells share the action row's right edge, without repeating the head-row type, clock or tokens.
				if (width >= 120) {
					expect(lines[at + 1]).toMatch(/^ [│ ] {3}(⎿ .*?)? {2,}claude-opus-5-5:high · 100% cached · /);
					expect(lines[at + 1]).not.toMatch(/8m26s|60k tok/);
					expect(visibleWidth(lines[at + 1])).toBe(width);
				} else expect(lines[at + 1]).not.toContain("claude-opus");
			}
			const job = lines.find((line) => line.includes("bash-28"))!;
			expect(job.endsWith("  10m17s")).toBe(true);
			expect(visibleWidth(job)).toBe(width);
		}
	});

	it("shows more of each goal on a wider terminal and the whole goal once it fits", () => {
		for (const child of children) {
			const shown = WIDTHS.map((width) => shownGoal(scene(width), child.id).replace(/…$/, ""));
			for (const [index, goal] of shown.entries()) {
				expect(child.goal!.startsWith(goal)).toBe(true);
				if (index > 0) expect(goal.length).toBeGreaterThanOrEqual(shown[index - 1].length);
			}
			expect(shown.at(-1)).toBe(child.goal);
		}
	});

	it("keeps the narrow form under the grid's minimum width", () => {
		const lines = scene(50);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(50);
		// Contract: the same two rows as on a wide terminal: the head (goal cut first, then stats), then the `⎿` row.
		for (const child of children) {
			const head = lines.indexOf(headOf(lines, child.id));
			expect(plain(lines[head])).toMatch(/\d+m\d+s|idle/);
			// A working agent's action is the row under its head; an idle one takes one row.
			if (child.status !== "idle") expect(plain(lines[head + 1])).toMatch(/^ [│ ] {3}⎿ /);
		}
	});
});
