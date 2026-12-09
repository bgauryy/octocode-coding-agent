import { animationClock, visibleWidth } from "@octocodeai/octocode-tui";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Finished } from "../../src/octocode/team/panel/compact.ts";
import { widgetLines, widgetRows } from "../../src/octocode/team/panel/layout.ts";
import { theme } from "./fake-host.ts";

// Reduced motion draws a running light as a full ⏺: an animation or a state, never a half-filled circle held still.
beforeEach(() => animationClock.setReducedMotion(true));
afterEach(() => animationClock.setReducedMotion(false));

const NOW = 1_000_000_000;
const ME = "jolly-seahorse";
const REPO = "/repo";
const member = (id: string, extra: Partial<Member> = {}): Member => ({
	id,
	role: "general",
	pid: process.pid,
	parentId: ME,
	status: "working",
	joinedAt: NOW - 1_110_000,
	updatedAt: NOW,
	toolCalls: 12,
	input: 922_000,
	cacheRead: 866_000,
	output: 10_000,
	cost: 1.12,
	unpriced: false,
	checkout: REPO,
	cwd: REPO,
	...extra,
});

/** panel.md §4: main, three subagents (one waits for approval, one works and sent a message, one is done), two peers. */
const main = member(ME, {
	role: "main",
	parentId: undefined,
	model: "anthropic/claude-opus-4-5:high",
	goal: "TUI redesign RFC",
	activity: "agent: spawn researcher",
	cost: 3.29,
});
const squid = member("cheeky-squid", {
	role: "researcher",
	model: "anthropic/claude-sonnet-4-5:medium",
	goal: "Panel row audit",
	joinedAt: NOW - 300_000,
	cost: 0.31,
	waiting: "approval",
});
const mantle = member("snappy-mantle", {
	role: "implementer",
	model: "anthropic/claude-opus-4-5:high",
	goal: "B657+B658: remove extension surface and llama.cpp leftovers",
	activity: "shell: ls .octocode/tmp/dd-myfile-with-a-long-name/output",
});
const otter = member("brave-otter", {
	model: "anthropic/claude-haiku-4-5:low",
	goal: "Count footer parts",
	status: "idle",
	joinedAt: NOW - 1_105_000,
	cost: 0.02,
});
const peer = (id: string, extra: Partial<Member>) =>
	member(id, { role: "main", parentId: undefined, status: "idle", ...extra });
const peers = [
	peer("other-peer", {
		model: "anthropic/claude-opus-4-5:high",
		goal: "peer session A",
		status: "working",
		joinedAt: NOW - 2_462_000,
		cost: 5.1,
	}),
	peer("second-peer", {
		model: "anthropic/claude-opus-4-5:medium",
		goal: "peer session B",
		joinedAt: NOW - 190_000,
		cost: 0.4,
	}),
];
const message: Traffic = {
	id: 850,
	replyTo: 848,
	from: "snappy-mantle",
	to: ["other-peer"],
	text: "Do you still hold src/octocode/team/panel/rows.ts? I need to change the grid helpers and the tree prefix; reply with a time or release it.",
	at: NOW - 12_000,
	state: "awaiting reply",
};
const finished: Finished[] = [
	{
		member: otter,
		at: NOW - 5_000,
		end: { outcome: "done", headline: "Footer has 14 parts; 3 duplicate token counts" },
	},
];
const scene = (width: number, rows?: number, expanded?: "all") =>
	widgetLines([main, squid, mantle, ...peers], ME, NOW, theme, width, [message], rows, finished, [], true, expanded);

const edge = (width: number, left: string, right: string) =>
	`${left}${" ".repeat(width - visibleWidth(left) - visibleWidth(right))}${right}`;

/** Where each ` · ` starts on a line, in terminal cells. */
const separators = (line: string) => {
	const cells: number[] = [];
	for (let at = line.indexOf(" · "); at >= 0; at = line.indexOf(" · ", at + 1))
		cells.push(visibleWidth(line.slice(0, at)));
	return cells;
};
/** The grid rows: this session's, each agent's and each peer's. */
const heads = (lines: string[]) => lines.filter((line) => /^ (🦑|[├└│ ]*[├└] )/.test(line));

// Contract: every live agent has a head row and a `⎿` row under its name (its action, or why it waits); idle and
// finished agents take one row; this session's activity is inline on its own row; cost joins the stats on the head row;
// the message body leaves first when the 10-row budget is short, so the peers fold to one row.
const AT_80 = [
	" 🦑 jolly-seahorse ⏺ · agent: spawn researcher",
	" ├ ⏺ snappy-mantle  implementer · B657+B658: remove …  18m30s · 66k tok · ≈$1.12",
	" │   ⎿ shell: ls .octocode/tmp/dd-myfile-with-a-long-name/output",
	" │   ✉ #850 ↩#848 → other-peer · awaiting reply · 12s ago",
	" ├ ◉ brave-otter                · Count footer parts   18m20s · 66k tok · ≈$0.02",
	" │   ⎿ Footer has 14 parts; 3 duplicate token counts",
	" └ ◐ cheeky-squid   researcher  · Panel row audit          5m · 66k tok · ≈$0.31",
	"     ⎿ waits for your approval",
	" 🦑 2 peers · other-peer ⏺ second-peer ○",
];
const AT_120 = [
	" 🦑 jolly-seahorse ⏺ · agent: spawn researcher",
	" ├ ⏺ snappy-mantle  implementer · B657+B658: remove extension surface and llama.cpp leftovers  18m30s · 66k tok · ≈$1.12",
	" │   ⎿ shell: ls .octocode/tmp/dd-myfile-with-a-long-name/output",
	" │   ✉ #850 ↩#848 → other-peer · awaiting reply · 12s ago",
	" ├ ◉ brave-otter                · Count footer parts                                           18m20s · 66k tok · ≈$0.02",
	" │   ⎿ Footer has 14 parts; 3 duplicate token counts",
	" └ ◐ cheeky-squid   researcher  · Panel row audit                                                  5m · 66k tok · ≈$0.31",
	"     ⎿ waits for your approval",
	" 🦑 2 peers · other-peer ⏺ second-peer ○",
];
/** A wide terminal (120+) puts an open agent's model, cache, tool and lock cells at the right edge of its `⎿` row. */
const DETAIL_CELLS = {
	"snappy-mantle": "claude-opus-4-5:high · 94% cached · 12 tool calls",
	"brave-otter": "claude-haiku-4-5:low · 94% cached · 12 tool calls",
	"cheeky-squid": "claude-sonnet-4-5:medium · 94% cached · 12 tool calls",
};

describe("agents panel grid (panel.md §4 mockups)", () => {
	it("reproduces the 80-column mockup: a head row and a ⎿ row per agent, no detail cells below 120", () => {
		expect(scene(80)).toEqual(AT_80);
		expect(scene(80, undefined, "all")).toEqual(AT_80);
	});

	it("reproduces the 120-column mockup, and an open agent's detail cells join its ⎿ row", () => {
		expect(scene(120)).toEqual(AT_120);
		const open = scene(120, undefined, "all");
		expect(open).toHaveLength(AT_120.length);
		for (const [id, cells] of Object.entries(DETAIL_CELLS)) {
			const at = open.findIndex((line) => line.includes(` ${id} `));
			expect(open[at + 1]).toMatch(/^ [│ ]   ⎿ /);
			expect(open[at + 1].endsWith(cells)).toBe(true);
			expect(visibleWidth(open[at + 1])).toBe(120);
		}
	});

	it("reproduces the 200-column mockup with stats at the right edge of the head row", () => {
		const lines = scene(200);
		expect(lines[0]).toBe(" 🦑 jolly-seahorse ⏺ · agent: spawn researcher");
		expect(lines[1]).toBe(
			edge(
				200,
				" ├ ⏺ snappy-mantle  implementer · B657+B658: remove extension surface and llama.cpp leftovers",
				"18m30s · 66k tok · ≈$1.12",
			),
		);
		expect(lines[2]).toBe(" │   ⎿ shell: ls .octocode/tmp/dd-myfile-with-a-long-name/output");
		const open = scene(200, undefined, "all");
		expect(open[1]).toBe(lines[1]);
		expect(open[2]).toBe(edge(200, lines[2], DETAIL_CELLS["snappy-mantle"]));
	});

	it("starts every grid column at the same cell on every row, and draws no 🐙", () => {
		for (const width of [80, 120, 200]) {
			const lines = scene(width);
			const rows = heads(lines);
			expect(rows).toHaveLength(5);
			// Goal and usage separators line up on every agent row.
			expect(new Set(rows.slice(1, 4).map((line) => separators(line).join(","))).size, `width ${width}`).toBe(1);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(lines.join("\n")).not.toContain("🐙");
		}
	});

	it("caps a message block at three lines and 100 columns, ending a longer body in …", () => {
		const long = { ...message, text: `${"word ".repeat(80)}end` };
		const lines = widgetLines([main, mantle], ME, NOW, theme, 200, [long]);
		const at = lines.findIndex((line) => line.includes("✉ #850"));
		const block = lines.slice(at);
		expect(block).toHaveLength(3);
		for (const line of block) expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		expect(block[2].replace(/\x1b\[[0-9;]*m/g, "")).toMatch(/…"$/);
	});

	it("shows up to two peers of this checkout, and none from another worktree", () => {
		const third = peer("third-peer", { goal: "peer session C", joinedAt: NOW - 100_000 });
		const elsewhere = peer("far-peer", { checkout: "/other-worktree" });
		const lines = widgetLines([main, squid, ...peers, third, elsewhere], ME, NOW, theme, 120, [], 60);
		expect(lines.filter((line) => line.startsWith(" 🦑")).length).toBe(3);
		expect(lines).toContain("   peers +1");
		expect(lines.join("\n")).not.toContain("far-peer");
	});
});

describe("agents panel row budget", () => {
	const crowd = Array.from({ length: 8 }, (_, index) =>
		member(`agent-${index}`, {
			goal: `Task ${index}`,
			activity: "shell: a command too long to sit beside the goal column at all",
		}),
	);
	const notes = crowd.map((agent, index): Traffic => ({ ...message, id: 900 + index, from: agent.id }));

	it("fits the row budget: the agent that needs you keeps its row and reason, the rest collapse to +N more", () => {
		const waiting = { ...crowd[7], waiting: "approval" as const };
		const lines = widgetLines([main, ...crowd.slice(0, 7), waiting, ...peers], ME, NOW, theme, 120, notes, 45);
		expect(lines.length).toBeLessThanOrEqual(10);
		// The urgent agent keeps a row, in start order: the kept rows are the first ones that fit, plus it.
		const at = lines.findIndex((line) => line.includes("agent-7"));
		expect(at).toBeGreaterThan(0);
		expect(lines[at + 1]).toContain("⎿ waits for your approval");
		expect(lines.findIndex((line) => line.includes("agent-0"))).toBeLessThan(at);
		// Contract: live agents keep their `⎿` rows, so the budget (10 rows) leaves the others to `+N more`.
		expect(lines.some((line) => /^ \+\d more · ⏺ \d$/.test(line))).toBe(true);
		expect(lines.join("\n")).toContain("other-peer");
		// Every agent row still carries the tree.
		for (const line of lines.slice(1, -1)) if (line.includes("agent-")) expect(line).toMatch(/^ [│ ]*[├└] /);
	});

	it("never takes more than 10 rows, however tall the terminal or when its height is unknown", () => {
		for (const rows of [undefined, 60, 200]) {
			const lines = widgetLines([main, ...crowd, ...peers], ME, NOW, theme, 120, notes, rows);
			expect(lines.length, `rows ${rows}`).toBeLessThanOrEqual(10);
		}
	});

	it("maps continuation and message lines to their agent for a click", () => {
		const { lines, owners } = widgetRows([{ ...main, activity: undefined }, mantle], ME, NOW, theme, 120, [message]);
		expect(owners[0]).toBeUndefined();
		expect(lines.slice(1).every((_, index) => owners[index + 1] === "snappy-mantle")).toBe(true);
	});
});

describe("agents panel role cell and message age", () => {
	const rowOf = (lines: string[], id: string) => lines.find((line) => line.includes(id));
	/** The detail line under an agent's row: open rows show it right below. */
	const detailOf = (lines: string[], id: string) => lines[lines.findIndex((line) => line.includes(id)) + 1];
	const open = (members: Member[]) => widgetLines(members, ME, NOW, theme, 120, [], undefined, [], [], true, "all");
	// Contract: the role is a plain column after the name (no brackets); cost joins the head's stats; an open agent's model,
	// cache and tool cells sit at the right edge of the row under it.
	const CELLS = "94% cached · 12 tool calls";
	const HEAD = "18m30s · 66k tok · ≈$1.12";

	it("shows `role:?` on a runner child's head, whose effort its own process owns", () => {
		const runner = member("codex-9a1b", { role: "implementer", mailbox: "pull" });
		const lines = open([main, runner]);
		expect(rowOf(lines, "codex-9a1b")).toBe(edge(120, " └ ⏺ codex-9a1b  implementer:?", HEAD));
		expect(detailOf(lines, "codex-9a1b")).toBe(edge(120, "     ", CELLS));
		// The level its model carries is not the effort the runner works at: the `?` stays.
		const reported = open([main, { ...runner, model: "openai/gpt-5:high" }]);
		expect(rowOf(reported, "codex-9a1b")).toContain("implementer:?");
		expect(detailOf(reported, "codex-9a1b")).toBe(edge(120, "     ", `gpt-5:high · ${CELLS}`));
	});

	it("shows the role for an id that starts with it", () => {
		const named = member("researcher-3fa9", { role: "researcher", model: "anthropic/claude-sonnet-4-5:medium" });
		const bare = member("general-77aa", { role: "general" });
		const lines = open([main, named, bare]);
		expect(rowOf(lines, "researcher-3fa9")).toBe(edge(120, " ├ ⏺ researcher-3fa9  researcher", HEAD));
		expect(detailOf(lines, "researcher-3fa9")).toBe(edge(120, " │   ", `claude-sonnet-4-5:medium · ${CELLS}`));
		// The default role carries no tag; any other role does.
		expect(rowOf(lines, "general-77aa")).toBe(edge(120, " └ ⏺ general-77aa", HEAD));
		expect(detailOf(lines, "general-77aa")).toBe(edge(120, "     ", CELLS));
	});

	it("keeps the effort of a general runner child visible as `general:?`", () => {
		const runner = member("codex-9a1b", { role: "general", mailbox: "pull" });
		const lines = open([main, runner]);
		expect(rowOf(lines, "codex-9a1b")).toBe(edge(120, " └ ⏺ codex-9a1b  general:?", HEAD));
	});

	it("reads a message's age from its own timestamp", () => {
		const old = { ...message, at: NOW - 5 * 60_000 - 20_000 };
		const lines = widgetLines([main, mantle], ME, NOW, theme, 120, [old]);
		expect(lines).toContain("     ✉ #850 ↩#848 → other-peer · awaiting reply · 5m ago");
	});
});
