import { panelCtx } from "./panel-host.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { describe, expect, it, vi } from "vitest";
import { RunningWork } from "../../src/octocode/shared/running-work.ts";
import { AgentsView } from "../../src/octocode/team/panel.ts";
import type { Team } from "../../src/octocode/team/session.ts";

import { tmp } from "./helpers.ts";

/** A terminal-client session: footer team status when idle, below-editor widget when subagents are live. */
const setup = () => {
	const view = {
		members: [] as Member[],
		traffic: [] as never[],
		error: undefined as string | undefined,
		retrying: false,
	};
	let tick: (() => void) | undefined;
	const team = {
		id: "main-aaaaaa",
		view,
		approvals: undefined,
		poll: () => undefined,
		watch: (cb: () => void) => {
			tick = cb;
			return () => undefined;
		},
	} as unknown as Team;
	const ctx = panelCtx({ cwd: tmp(), mode: "terminal-client" });
	const setWidgetSpy = vi.spyOn(ctx.ui, "setWidget");
	const panel = new AgentsView(team, new RunningWork());
	panel.start(ctx);
	return { view, ctx, panel, setWidgetSpy, tick: () => tick?.() };
};

describe("the footer's team status without a widget", () => {
	it("names this session, then shows the outage, then names it again on recovery", () => {
		const s = setup();
		s.tick();
		expect(s.ctx.ui.statuses.get("octocode-team")).toContain("main-aaaaaa");
		s.view.error = "schema v9 is newer";
		s.tick();
		expect(s.ctx.ui.statuses.get("octocode-team")).toBe("team off");
		// An alert tone: the client keeps it on a narrow row and gives it the alert rows.
		expect(s.ctx.ui.statusTones.get("octocode-team")).toBe("error");
		s.view.retrying = true;
		s.tick();
		expect(s.ctx.ui.statuses.get("octocode-team")).toBe("team retrying");
		expect(s.ctx.ui.statusTones.get("octocode-team")).toBe("warning");
		s.view.error = undefined;
		s.view.retrying = false;
		s.tick();
		expect(s.ctx.ui.statuses.get("octocode-team")).toContain("main-aaaaaa");
		expect(s.ctx.ui.statusTones.get("octocode-team")).toBe("muted");
		// No widget is mounted for a client that cannot draw one.
		expect(s.ctx.ui.widgets.size).toBe(0);
		s.panel.stop(s.ctx);
		expect(s.ctx.ui.statuses.get("octocode-team")).toBeUndefined();
	});

	it("publishes expandable subagent rows in terminal-client mode and restores footer when agents expire", () => {
		vi.useFakeTimers();
		try {
			const now = 1_700_000_000_000;
			vi.setSystemTime(now);
			const s = setup();
			s.tick();
			expect(s.ctx.ui.widgets.size).toBe(0);
			expect(s.ctx.ui.statuses.get("octocode-team")).toContain("main-aaaaaa");

			const main: Member = {
				id: "main-aaaaaa",
				role: "main",
				pid: process.pid,
				status: "idle",
				joinedAt: now - 60_000,
				updatedAt: now,
				toolCalls: 0,
				input: 0,
				cacheRead: 0,
				output: 0,
				cost: 0,
				unpriced: false,
				cwd: "/Users/me/code/repo",
			};
			const sub: Member = {
				id: "swift-otter",
				role: "implementer",
				pid: process.pid,
				status: "working",
				parentId: "main-aaaaaa",
				joinedAt: now - 537_000,
				updatedAt: now,
				toolCalls: 42,
				input: 4_100_000,
				cacheRead: 3_900_000,
				output: 9_000,
				cost: 1,
				unpriced: false,
				model: "claude-sonnet-5-5:medium",
				goal: "B539: Rust TUI subagent flows",
				activity: "shell: cd /Users/me/code/repo && yarn vitest run",
				locks: ["a", "b"],
				cwd: "/Users/me/code/repo",
			};
			s.view.members = [main, sub];
			s.tick();

			expect(s.setWidgetSpy).not.toHaveBeenCalled();
			expect(s.ctx.ui.statuses.get("octocode-team")).toContain("main-aaaaaa");
			expect(s.ctx.row("swift-otter")).toMatchObject({ id: "swift-otter", clickable: true });
			s.ctx.clickAgent("swift-otter");
			const details = JSON.stringify(s.ctx.row("swift-otter"));
			expect(details).toContain("shell: yarn vitest run");
			expect(details).toContain("anthropic/sonnet-5-5:med");
			expect(details).toContain("95% cached");
			expect(details).toContain("42 tool calls");
			expect(details).toContain("≈$1.00");
			expect(details).toContain("B539: Rust TUI subagent flows");
			s.view.members = [
				{ ...main, status: "working", activity: "Writing" },
				sub,
				{
					...sub,
					id: "brisk-falcon",
					role: "researcher",
					goal: "Audit model send/receive, streaming, auth, retry",
					activity: "Preparing tool calls",
				},
				{
					...sub,
					id: "warm-tuna",
					role: "researcher",
					goal: "Audit provider/model setup and setting defaults",
					activity: "localSearch",
				},
			];
			s.tick();
			expect(s.ctx.widget()?.rows).toHaveLength(3);
			const rows = JSON.stringify(s.ctx.widget());
			expect(rows).toContain("Preparing tool calls");
			expect(rows).toContain("localSearch");
			// Subagent leaves and expires past FINISHED_MS -> panel unmounts and footer status returns.
			s.view.members = [main];
			s.tick();
			vi.advanceTimersByTime(31_000);
			s.tick();
			expect(s.ctx.ui.widgets.size).toBe(0);
			expect(s.ctx.ui.statuses.get("octocode-team")).toContain("main-aaaaaa");
			expect(s.ctx.ui.statusTones.get("octocode-team")).toBe("muted");

			s.panel.stop(s.ctx);
		} finally {
			vi.useRealTimers();
		}
	});
});
