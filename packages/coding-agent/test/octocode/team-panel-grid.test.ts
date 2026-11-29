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

const AT_80 = [
	" 🦑 jolly-seahorse ⏺             · TUI redesign RFC",
	" │                                 ↳ agent: spawn researcher",
	" ├ ⏺ snappy-mantle [implementer] · B657+B658: remove extensio…  18m30s · 66k tok",
	" │   ✉ #850 ↩#848 → other-peer · awaiting reply · 12s ago",
	' │     "Do you still hold src/octocode/team/panel/rows.ts? I need to change',
	' │      the grid helpers and the tree prefix; reply with a time or release it."',
	" ├ ◉ brave-otter                 · Count footer parts           18m20s · 66k tok",
	" │   ↳ Footer has 14 parts; 3 duplicate token counts",
	" └ ◐ cheeky-squid [researcher]   · Panel row audit                  5m · 66k tok",
	"     ↳ waits for your approval",
	"   peers",
	" 🦑 other-peer ⏺                 · peer session A               41m02s · 66k tok",
	" 🦑 second-peer ○                · peer session B                3m10s · 66k tok",
];
const AT_120 = [
	" 🦑 jolly-seahorse ⏺             · TUI redesign RFC",
	" │                                 ↳ agent: spawn researcher",
	" ├ ⏺ snappy-mantle [implementer] · B657+B658: remove extension surface and llama.cpp leftovers          18m30s · 66k tok",
	" │   ✉ #850 ↩#848 → other-peer · awaiting reply · 12s ago",
	' │     "Do you still hold src/octocode/team/panel/rows.ts? I need to change the grid helpers and',
	' │      the tree prefix; reply with a time or release it."',
	" ├ ◉ brave-otter                 · Count footer parts                                                   18m20s · 66k tok",
	" │   ↳ Footer has 14 parts; 3 duplicate token counts",
	" └ ◐ cheeky-squid [researcher]   · Panel row audit                                                          5m · 66k tok",
	"     ↳ waits for your approval",
	"   peers",
	" 🦑 other-peer ⏺                 · peer session A                                                       41m02s · 66k tok",
	" 🦑 second-peer ○                · peer session B                                                        3m10s · 66k tok",
];
/** Each agent's detail line, without the time and tokens already on its head row. */
const detail = (width: number, left: string, cost: string) => edge(width, left, `${cost} · 94% cached · 12 tool calls`);
const DETAILS_80 = {
	"snappy-mantle": detail(80, " │   claude-opus-4-5:high", "≈$1.12"),
	"brave-otter": detail(80, " │   claude-haiku-4-5:low", "≈$0.02"),
	"cheeky-squid": detail(80, "     claude-sonnet-4-5:medium", "≈$0.31"),
};
const DETAILS_120 = {
	"snappy-mantle": detail(120, " │   claude-opus-4-5:high", "≈$1.12"),
	"brave-otter": detail(120, " │   claude-haiku-4-5:low", "≈$0.02"),
	"cheeky-squid": detail(120, "     claude-sonnet-4-5:medium", "≈$0.31"),
};
/** Every agent's detail and activity goes directly under its head row when open. */
const opened = (mockup: string[], details: Record<string, string>, activity: string) =>
	mockup
		// The expanded rows use the message-body budget; the waiting header and reason stay.
		.filter((line) => !line.includes('"Do you still hold') && !line.includes("the tree prefix; reply with a time"))
		.flatMap((line) => {
			const id = Object.keys(details).find((each) => line.includes(` ${each} `));
			return id ? [line, details[id], ...(id === "snappy-mantle" ? [activity] : [])] : [line];
		});

describe("agents panel grid (panel.md §4 mockups)", () => {
	it("reproduces the 80-column mockup with head-row usage and expanded detail and activity", () => {
		expect(scene(80)).toEqual(AT_80);
		expect(scene(80, undefined, "all")).toEqual(
			opened(AT_80, DETAILS_80, " │   ↳ shell: ls .octocode/tmp/dd-myfile-with-a-long-name/output"),
		);
	});

	it("reproduces the 120-column mockup without joining activity to the goal", () => {
		expect(scene(120)).toEqual(AT_120);
		expect(scene(120, undefined, "all")).toEqual(
			opened(
				AT_120,
				DETAILS_120,
				" │                                 ↳ shell: ls .octocode/tmp/dd-myfile-with-a-long-name/output",
			),
		);
	});

	it("reproduces the 200-column mockup with usage on the head and remaining spend below", () => {
		const lines = scene(200);
		expect(lines[0]).toBe(" 🦑 jolly-seahorse ⏺             · TUI redesign RFC");
		expect(lines[1]).toBe(" │                                 ↳ agent: spawn researcher");
		expect(lines[2]).toBe(
			edge(
				200,
				" ├ ⏺ snappy-mantle [implementer] · B657+B658: remove extension surface and llama.cpp leftovers",
				"18m30s · 66k tok",
			),
		);
		expect(lines.join("\n")).not.toContain("↳ shell:");
		const open = scene(200, undefined, "all");
		expect(open[0]).toBe(lines[0]);
		expect(open[1]).toBe(lines[1]);
		expect(open[2]).toBe(lines[2]);
		expect(open[3]).toBe(detail(200, " │   claude-opus-4-5:high", "≈$1.12"));
		expect(open[4]).toBe(
			" │                                 ↳ shell: ls .octocode/tmp/dd-myfile-with-a-long-name/output",
		);
	});

	it("starts every grid column at the same cell on every row, and draws no 🐙", () => {
		for (const width of [80, 120, 200]) {
			const lines = scene(width);
			const rows = heads(lines);
			expect(rows).toHaveLength(6);
			// Goal and usage separators line up on every non-root agent row.
			expect(new Set(rows.slice(1).map((line) => separators(line).join(","))).size, `width ${width}`).toBe(1);
			expect(new Set(rows.map((line) => separators(line)[0])).size, `width ${width}`).toBe(1);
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

	it("fits a 15-row budget: the agent that needs you keeps its row and reason, the rest collapse to +N more", () => {
		const waiting = { ...crowd[7], waiting: "approval" as const };
		const lines = widgetLines([main, ...crowd.slice(0, 7), waiting, ...peers], ME, NOW, theme, 120, notes, 45);
		expect(lines.length).toBeLessThanOrEqual(15);
		// The urgent agent keeps a row, in start order: the kept rows are the first ones that fit, plus it.
		const at = lines.findIndex((line) => line.includes("agent-7"));
		expect(at).toBeGreaterThan(0);
		expect(lines[at + 1]).toContain("↳ waits for your approval");
		expect(lines.findIndex((line) => line.includes("agent-0"))).toBeLessThan(at);
		expect(lines.at(-2)).toMatch(/^ \+\d more · ⏺ \d$/);
		// Peers keep one row naming them all.
		expect(lines.at(-1)).toBe(" 🦑 2 peers · other-peer ⏺ second-peer ○");
		// Every agent row still carries the tree.
		for (const line of lines.slice(1, -1)) if (line.includes("agent-")) expect(line).toMatch(/^ [│ ]*[├└] /);
	});

	it("never takes more than 16 rows, however tall the terminal or when its height is unknown", () => {
		for (const rows of [undefined, 60, 200]) {
			const lines = widgetLines([main, ...crowd, ...peers], ME, NOW, theme, 120, notes, rows);
			expect(lines.length, `rows ${rows}`).toBeLessThanOrEqual(16);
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
	const SPEND = "≈$1.12 · 94% cached · 12 tool calls";
	const HEAD = "18m30s · 66k tok";

	it("shows `[role:?]` on a runner child's head, whose effort its own process owns", () => {
		const runner = member("codex-9a1b", { role: "implementer", mailbox: "pull" });
		const lines = open([main, runner]);
		expect(rowOf(lines, "codex-9a1b")).toBe(edge(120, " └ ⏺ codex-9a1b [implementer:?]", HEAD));
		expect(detailOf(lines, "codex-9a1b")).toBe(edge(120, "     ", SPEND));
		// The level its model carries is not the effort the runner works at: the `?` stays.
		const reported = open([main, { ...runner, model: "openai/gpt-5:high" }]);
		expect(rowOf(reported, "codex-9a1b")).toContain("[implementer:?]");
		expect(detailOf(reported, "codex-9a1b")).toBe(edge(120, "     gpt-5:high", SPEND));
	});

	it("shows the role for an id that starts with it", () => {
		const named = member("researcher-3fa9", { role: "researcher", model: "anthropic/claude-sonnet-4-5:medium" });
		const bare = member("general-77aa", { role: "general" });
		const lines = open([main, named, bare]);
		expect(rowOf(lines, "researcher-3fa9")).toBe(edge(120, " ├ ⏺ researcher-3fa9 [researcher]", HEAD));
		expect(detailOf(lines, "researcher-3fa9")).toBe(edge(120, " │   claude-sonnet-4-5:medium", SPEND));
		// The default role carries no tag; any other role does.
		expect(rowOf(lines, "general-77aa")).toBe(edge(120, " └ ⏺ general-77aa", HEAD));
		expect(detailOf(lines, "general-77aa")).toBe(edge(120, "     ", SPEND));
	});

	it("keeps the effort of a general runner child visible as `[general:?]`", () => {
		const runner = member("codex-9a1b", { role: "general", mailbox: "pull" });
		const lines = open([main, runner]);
		expect(rowOf(lines, "codex-9a1b")).toBe(edge(120, " └ ⏺ codex-9a1b [general:?]", HEAD));
	});

	it("reads a message's age from its own timestamp", () => {
		const old = { ...message, at: NOW - 5 * 60_000 - 20_000 };
		const lines = widgetLines([main, mantle], ME, NOW, theme, 120, [old]);
		expect(lines).toContain("     ✉ #850 ↩#848 → other-peer · awaiting reply · 5m ago");
	});
});
