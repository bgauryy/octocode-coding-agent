import { describe, expect, it } from "vitest";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import { DatabaseFollower } from "../../src/octocode/shared/database-follower.ts";
import { onDialogsChange, withDialog } from "../../src/octocode/shared/locks.ts";
import { onEvery } from "../../src/octocode/shared/clock.ts";
import { createRunScope } from "../../src/octocode/subagents/run-host/run-scope.ts";
import { currentRunEnv } from "../../src/octocode/subagents/run-host/scoped-env.ts";

// Real timers on purpose: fake timers do not carry the async context a real interval does.
const EVERY_MS = 5;
const role = () => currentRunEnv()?.OCTOCODE_TEST_ROLE;

/** Resolves with what the listener's body saw on its first tick. */
function firstTick(subscribe: (listener: () => void) => () => void): Promise<string | undefined> {
	return new Promise((resolve) => {
		const stop = subscribe(() => {
			stop();
			resolve(role());
		});
	});
}

describe("shared clock listeners keep the scope they subscribed in", () => {
	it("a parent and each hosted run see their own environment, whoever subscribed first", async () => {
		const childA = createRunScope({ OCTOCODE_TEST_ROLE: "a" });
		const childB = createRunScope({ OCTOCODE_TEST_ROLE: "b" });
		// The child subscribes first: the interval is created inside its scope.
		const a = childA.run(() => firstTick((listener) => onEvery(EVERY_MS, listener)));
		const parent = firstTick((listener) => onEvery(EVERY_MS, listener));
		const b = childB.run(() => firstTick((listener) => sharedClock.subscribe(listener, { everyMs: EVERY_MS })));
		expect(await Promise.all([a, parent, b])).toEqual(["a", undefined, "b"]);
		expect(sharedClock.isRunning()).toBe(false);
	});

	it("the parent's own tick never reads the child's environment when the parent subscribed after a child", async () => {
		const child = createRunScope({ OCTOCODE_TEST_ROLE: "c" });
		const stopChild = child.run(() => onEvery(EVERY_MS, () => {}));
		try {
			expect(await firstTick((listener) => onEvery(EVERY_MS, listener))).toBeUndefined();
		} finally {
			stopChild();
		}
	});
});

describe("other emitters that several sessions listen to", () => {
	it("a shared database follower runs each listener in the scope that subscribed it", async () => {
		let stamp = 0;
		const follower = new DatabaseFollower(
			() => String(stamp),
			() => false,
		);
		const childA = createRunScope({ OCTOCODE_TEST_ROLE: "a" });
		const childB = createRunScope({ OCTOCODE_TEST_ROLE: "b" });
		const seenBy: Record<string, Array<string | undefined>> = {};
		let allHeard!: () => void;
		const heard = new Promise<void>((resolve) => (allHeard = resolve));
		const listen = (name: string) => () => {
			(seenBy[name] ??= []).push(role());
			if (Object.keys(seenBy).length === 3) allHeard();
		};
		const stops = [
			childA.run(() => follower.subscribe(listen("a"))),
			follower.subscribe(listen("parent")),
			childB.run(() => follower.subscribe(listen("b"))),
		];
		try {
			stamp = 1;
			await heard;
		} finally {
			for (const stop of stops) stop();
		}
		expect(seenBy).toEqual({ a: ["a"], parent: [undefined], b: ["b"] });
	}, 10_000);

	it("a dialog queue change reaches each listener in its own scope, whichever session caused it", async () => {
		const seenBy: Array<[string, string | undefined]> = [];
		const child = createRunScope({ OCTOCODE_TEST_ROLE: "a" });
		const stops = [
			child.run(() => onDialogsChange(() => seenBy.push(["child", role()]))),
			onDialogsChange(() => seenBy.push(["parent", role()])),
		];
		try {
			// The parent's dialog changes the queue; the child's listener must not run in the parent's scope, nor the reverse.
			await withDialog(async () => undefined);
			await child.run(() => withDialog(async () => undefined));
		} finally {
			for (const stop of stops) stop();
		}
		for (const [name, seen] of seenBy) expect(seen).toBe(name === "child" ? "a" : undefined);
		expect(seenBy.length).toBeGreaterThan(0);
	});
});
