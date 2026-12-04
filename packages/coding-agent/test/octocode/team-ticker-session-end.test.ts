import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { liveSession } from "./team-live-session.ts";

/** The shared clock beats once a second: two and a half seconds hold at least two beats. */
const BEATS_MS = 2_500;

// Only the shared clock's interval and the dates its due times read are faked, so the session itself runs on real timers.
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
	vi.useRealTimers();
});

/** The rejections the shared clock reports (`common/src/clock.ts`) while the clock advances, and the timers left running. */
async function advance(): Promise<{ rejected: unknown[]; timers: number }> {
	const rejected: unknown[] = [];
	const listener = (reason: unknown) => rejected.push(reason);
	process.on("unhandledRejection", listener);
	try {
		vi.advanceTimersByTime(BEATS_MS);
		await vi.advanceTimersByTimeAsync(0);
		await new Promise<void>((resolve) => setImmediate(resolve));
	} finally {
		process.off("unhandledRejection", listener);
	}
	return { rejected, timers: vi.getTimerCount() };
}

/** The rejections thrown from the team (other features that outlive a direct dispose are not this test's subject). */
const fromTeam = (rejected: unknown[]) =>
	rejected.filter((error) => String((error as Error).stack).includes("/octocode/team/")).map(String);

it("stops beating once its session was disposed without a shutdown event", async () => {
	const live = await liveSession({ tools: [] });
	const ctx = live.session.featureHost.createContext();
	try {
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		live.peer.stop();
		live.session.dispose();
		expect(() => ctx.cwd).toThrow("stale");
		const { rejected } = await advance();
		expect(fromTeam(rejected)).toEqual([]);
	} finally {
		await live.close();
	}
}, 30_000);

it("stops beating after a normal session shutdown", async () => {
	const live = await liveSession({ tools: [] });
	try {
		await live.close();
		const { rejected } = await advance();
		expect(fromTeam(rejected)).toEqual([]);
	} finally {
		await live.close();
	}
}, 30_000);
