import { panelCtx } from "./panel-host.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentsView } from "../../src/octocode/team/panel.ts";
import { tmp } from "./helpers.ts";

const member = (id: string, extra: Partial<Member> = {}): Member => ({
	id,
	role: "general",
	pid: process.pid,
	status: "idle",
	joinedAt: 0,
	updatedAt: 0,
	toolCalls: 2,
	input: 0,
	cacheRead: 0,
	output: 0,
	cost: 0,
	unpriced: false,
	...extra,
});

afterEach(() => {
	vi.useRealTimers();
});

/** A mounted panel over a fake team; `agent` is the one child's state, which a test changes between ticks. */
function mount(agent: () => Partial<Member>) {
	const joined = Date.now() - 20_000;
	const team = {
		id: "me-0001",
		get view() {
			const now = Date.now();
			return {
				members: [
					member("me-0001", { updatedAt: now, joinedAt: joined }),
					member("worker-1a2b", { parentId: "me-0001", joinedAt: joined, updatedAt: now, ...agent() }),
				],
				traffic: [],
			};
		},
		poll: () => undefined,
		watch(listener: () => void) {
			const timer = setInterval(listener, 1_000);
			listener();
			return () => clearInterval(timer);
		},
	};
	const view = new AgentsView(team as never);
	const ctx = panelCtx({ cwd: tmp() });
	view.start(ctx);
	return { ctx, view };
}

describe("structured panel updates", () => {
	it("publishes state changes at the team ticker cadence and stops on disposal", () => {
		vi.useFakeTimers();
		let status: Member["status"] = "working";
		const { ctx, view } = mount(() => ({ status }));
		const state = () => ctx.row("worker-1a2b")?.state;
		expect(state()).toBe("running");
		const count = ctx.patches.length;
		vi.advanceTimersByTime(999);
		expect(ctx.patches).toHaveLength(count);
		status = "idle";
		vi.advanceTimersByTime(1);
		expect(state()).toBe("pending");
		expect(ctx.patches).toHaveLength(count + 1);
		view.stop(ctx);
		expect(ctx.widget()).toBeNull();
		vi.advanceTimersByTime(2_000);
		expect(ctx.patches).toHaveLength(count + 2);
	});
});
