import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import { animationClock } from "@octocodeai/octocode-common/terminal-animation";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import { registerNotify } from "../../src/octocode/ui/notify.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { liveSession } from "./team-live-session.ts";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
	vi.useRealTimers();
});

/**
 * Follows the subscriptions made on `clock` from code whose stack names `owner`: how many are still subscribed. The
 * team's own ticker and other features share the clocks; only the owner under test is counted.
 */
function track(clock: { subscribe: (...args: never[]) => () => void }, owner: string) {
	const original = clock.subscribe.bind(clock);
	let open = 0;
	clock.subscribe = (...args: never[]) => {
		const stop = original(...args);
		if (!new Error("caller").stack?.includes(owner)) return stop;
		open += 1;
		let stopped = false;
		return () => {
			if (!stopped) open -= 1;
			stopped = true;
			stop();
		};
	};
	return {
		open: () => open,
		restore: () => {
			clock.subscribe = original;
		},
	};
}

async function beat(ms: number): Promise<void> {
	vi.advanceTimersByTime(ms);
	await vi.advanceTimersByTimeAsync(0);
	await new Promise<void>((resolve) => setImmediate(resolve));
}

it("a session disposed without a shutdown event leaves no clock listener of its backlog or title", async () => {
	const backlog = track(sharedClock, "/octocode/backlog/");
	const title = track(animationClock, "title-painter");
	const rejected: unknown[] = [];
	const onRejected = (reason: unknown) => rejected.push(reason);
	process.on("unhandledRejection", onRejected);
	const live = await liveSession({
		tools: [],
		extra: {
			register: (api) => {
				registerBacklog(api, { commands: new Subcommands(), isSubagent: false });
				registerNotify(api, {});
			},
			names: [],
		},
	});
	try {
		// No background memory pass: it would run past the disposal and report on its stale context (not under test).
		live.session.settingsManager.applyOverrides({ memory: { autoUpdate: "off" } });
		await live.session.featureHost.emit({ type: "agent_start" });
		expect(backlog.open()).toBeGreaterThan(0);
		expect(title.open()).toBeGreaterThan(0);
		live.peer.stop();
		live.team.stop();
		live.session.dispose();
		await beat(2_500);
		expect(backlog.open()).toBe(0);
		expect(title.open()).toBe(0);
		expect(rejected).toEqual([]);
	} finally {
		process.off("unhandledRejection", onRejected);
		backlog.restore();
		title.restore();
		await live.close();
	}
}, 30_000);
