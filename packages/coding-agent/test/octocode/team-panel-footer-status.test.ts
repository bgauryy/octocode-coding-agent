import { describe, expect, it } from "vitest";
import { RunningWork } from "../../src/octocode/shared/running-work.ts";
import { AgentsView } from "../../src/octocode/team/panel.ts";
import type { Team } from "../../src/octocode/team/session.ts";
import { fakeCtx } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/** A terminal-client session: no widget, so the footer's team status is the only place the team shows. */
const setup = () => {
	const view = {
		members: [] as never[],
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
	const panel = new AgentsView(team, new RunningWork());
	panel.start(ctx);
	return { view, ctx, panel, tick: () => tick?.() };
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
});
