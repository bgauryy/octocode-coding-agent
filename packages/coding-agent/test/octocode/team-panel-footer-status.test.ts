import type { Member } from "@octocodeai/octocode-contracts/team";
import type { Component } from "@octocodeai/octocode-tui";
import { describe, expect, it, vi } from "vitest";
import { RunningWork } from "../../src/octocode/shared/running-work.ts";
import { AgentsView } from "../../src/octocode/team/panel.ts";
import type { Team } from "../../src/octocode/team/session.ts";
import { fakeCtx } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const strip = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "");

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
	const ctx = fakeCtx({ cwd: tmp(), mode: "terminal-client" });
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

	it("mounts octocode-agents belowEditor with expanded subagent flow in terminal-client mode and restores footer when agents expire", () => {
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

			// Panel mounts belowEditor and suppresses duplicate octocode-team footer text.
			expect(s.ctx.ui.widgets.has("octocode-agents")).toBe(true);
			expect(s.ctx.ui.statuses.get("octocode-team")).toBeUndefined();
			expect(s.setWidgetSpy).toHaveBeenCalledWith("octocode-agents", expect.any(Function), {
				placement: "belowEditor",
			});

			const factory = s.ctx.ui.widgets.get("octocode-agents") as (
				tui: { requestRender: () => void; terminal: { rows: number } },
				theme: unknown,
			) => Component;
			const component = factory({ requestRender: () => undefined, terminal: { rows: 40 } }, s.ctx.ui.theme);
			const rendered = component.render(140).map(strip).join("\n");
			expect(rendered).toContain("swift-otter");
			expect(rendered).toContain("implementer ·");
			expect(rendered).toContain("B539: Rust TUI subagent flows");
			expect(rendered).toContain("claude-sonnet-5-5:medium");
			expect(rendered).toContain("≈$1.00");
			expect(rendered).toContain("95% cached");
			expect(rendered).toContain("42 tool calls");
			expect(rendered).toContain("⎿ shell: yarn vitest run");

			// With multiple subagents active, each live subagent keeps a head row and a `⎿ action` row under its name (no detail
			// cells: those are for a single agent on a wide terminal), and this session's activity is inline on its own row.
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
			const multiLines = component.render(138).map(strip);
			expect(multiLines).toHaveLength(7);
			expect(multiLines.join("\n")).not.toContain("42 tool calls");
			expect(multiLines[0]).toMatch(/^ 🦑 main-aaaaaa .* · Writing$/);
			expect(multiLines.join("\n")).toContain("⎿ shell: yarn vitest run");
			expect(multiLines.join("\n")).toContain("⎿ Preparing tool calls");
			expect(multiLines.join("\n")).toContain("⎿ localSearch");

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
