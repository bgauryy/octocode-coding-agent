import type { Member } from "@octocodeai/octocode-contracts/team";
import { visibleWidth } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { widgetRows } from "../../src/octocode/team/panel/layout.ts";
import { activityText } from "../../src/octocode/team/panel/activity.ts";
import { initTheme } from "../../src/theme/theme.ts";
import { theme } from "./fake-host.ts";

const NOW = 1_000_000_000;
const agent = (id: string, extra: Partial<Member> = {}): Member => ({
	id,
	role: "implementer",
	pid: process.pid,
	status: "working",
	parentId: "main-0001",
	joinedAt: NOW - 537_000,
	updatedAt: NOW,
	toolCalls: 42,
	// Every prompt token: 200k new ones and 3.9M read from cache.
	input: 4_100_000,
	cacheRead: 3_900_000,
	output: 9_000,
	cost: 1,
	unpriced: false,
	model: "claude-sonnet-5-5:medium",
	goal: "B607: Sonnet LLM-judge eval",
	activity: "shell: cd /Users/me/code/repo && yarn vitest run",
	locks: ["a", "b"],
	cwd: "/Users/me/code/repo",
	...extra,
});
const main = agent("main-0001", { role: "main", parentId: undefined, status: "idle", goal: undefined });
const team = [main, agent("sneaky-dolphin"), agent("wily-kelp", { activity: undefined, status: "idle" })];
const strip = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "");
const edge = (width: number, left: string, right: string) =>
	`${left}${" ".repeat(width - left.length - right.length)}${right}`;

// Contract: each agent has a head row (name, plain role column, goal, stats with cost) and, while it works, a `⎿ action`
// row under its name; an idle agent takes one row and reads `idle` in its stats.
describe("team panel: a head row and an action row per agent", () => {
	beforeAll(() => initTheme("dark"));

	it("keeps name and goal left and elapsed time, tokens and cost right; the action sits on its own row", () => {
		const { lines } = widgetRows(team, "main-0001", NOW, theme, 140);
		const row = strip(lines.find((line) => line.includes("sneaky-dolphin"))!);
		expect(row).toBe(
			edge(140, " ├ ⏺ sneaky-dolphin  implementer · B607: Sonnet LLM-judge eval", "8m57s · 209k tok · ≈$1.00"),
		);
		for (const hidden of ["claude-sonnet", "cached", "tool calls", "locks", "working", "shell:"])
			expect(row).not.toContain(hidden);
		expect(strip(lines[2])).toBe(" │   ⎿ shell: yarn vitest run");
		expect(lines).toHaveLength(4);
		// An idle agent takes one row and says `idle` in its stats.
		expect(strip(lines[3])).toMatch(
			/^ └ ○ wily-kelp +implementer · B607: Sonnet LLM-judge eval +idle · 209k tok · ≈\$1\.00$/,
		);
	});

	it("opens detail cells at the right edge of the action row, without repeating its elapsed time or tokens", () => {
		const open = widgetRows(
			team,
			"main-0001",
			NOW,
			theme,
			140,
			[],
			undefined,
			[],
			[],
			true,
			new Set(["sneaky-dolphin"]),
		);
		const text = open.lines.map(strip);
		expect(text).toHaveLength(4);
		expect(text[2]).toBe(
			edge(140, " │   ⎿ shell: yarn vitest run", "claude-sonnet-5-5:medium · 95% cached · 42 tool calls · 2 locks"),
		);
		expect(text[2]).not.toMatch(/8m57s|209k tok/);
		expect(open.owners).toEqual([undefined, "sneaky-dolphin", "sneaky-dolphin", "wily-kelp"]);
	});

	it("shows the current thinking gist below an expanded agent", () => {
		const thinking = agent("sneaky-dolphin", { activity: "Thinking: compare the footer rows" });
		const { lines, owners } = widgetRows(
			[main, thinking],
			"main-0001",
			NOW,
			theme,
			100,
			[],
			undefined,
			[],
			[],
			true,
			new Set([thinking.id]),
		);
		const text = lines.map(strip);
		expect(text[1]).toMatch(/sneaky-dolphin.*8m57s · 209k tok · ≈\$1\.00$/);
		expect(text[1]).not.toContain("Thinking:");
		expect(text[2]).toMatch(/^ +⎿ Thinking: compare the footer rows$/);
		expect(owners).toEqual([undefined, thinking.id, thinking.id]);
	});

	it("keeps every collapsed row within 80 and 60 columns and keeps its right-side stats", () => {
		const at = (width: number) => {
			const { lines, owners } = widgetRows(team, "main-0001", NOW, theme, width);
			for (const line of lines) expect(strip(line).length).toBeLessThanOrEqual(width);
			return { text: lines.map(strip), owners };
		};
		for (const width of [80, 60]) {
			const { text, owners } = at(width);
			const row = text.find((line) => line.includes("sneaky-dolphin"))!;
			expect(row).toContain("implementer");
			// The goal gives way first (cut to what is left); the cost leaves the stats before the goal is gone.
			expect(row).toContain(width === 80 ? "B607: Sonnet" : "B607:");
			expect(row).toMatch(/ {2}8m57s · 209k tok(?: · ≈\$1\.00)?$/);
			expect(text.join("\n")).toContain("⎿ shell:");
			expect(owners).toEqual([undefined, "sneaky-dolphin", "sneaky-dolphin", "wily-kelp"]);
		}
	});

	it("drops tokens and then the clock before losing identity at extreme widths", () => {
		const narrow = widgetRows(team, "main-0001", NOW, theme, 20).lines.map(strip)[1];
		expect(visibleWidth(narrow)).toBe(20);
		expect(narrow).toContain("sneaky");
		expect(narrow).toContain("8m57s");
		expect(narrow).not.toContain("209k tok");
		const tiny = widgetRows(team, "main-0001", NOW, theme, 8).lines.map(strip)[1];
		expect(visibleWidth(tiny)).toBe(8);
		expect(tiny).toContain("⏺");
		expect(tiny).not.toMatch(/8m57s|209k tok/);
	});
});

describe("activityText", () => {
	it("drops a leading cd and the checkout and home prefixes", () => {
		expect(activityText("shell: cd /a/repo && yarn test", [])).toBe("shell: yarn test");
		expect(activityText("cd '/a/my repo'; ls", [])).toBe("ls");
		expect(activityText("shell: cat /a/repo/src/x.ts", ["/a/repo"])).toBe("shell: cat src/x.ts");
		expect(activityText("read /home/me/notes.md", [], "/home/me")).toBe("read ~/notes.md");
		expect(activityText("shell: yarn test", ["/a/repo"])).toBe("shell: yarn test");
		expect(activityText(undefined, [])).toBe("");
	});
});
