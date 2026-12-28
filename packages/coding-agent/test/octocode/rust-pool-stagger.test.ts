import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";
import { prepareChild, type PreparedChild } from "./agent-context/capture.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";
import { hostRuns } from "./run-host/pool-harness.ts";

const prepared: PreparedChild[] = [];
const pools: RustPoolExecutor[] = [];
afterEach(async () => {
	for (const pool of pools.splice(0)) await pool.close();
	for (const each of prepared.splice(0)) each.cleanup();
});

/** Two children of one prompt-cache key in one pool, scripted to log when each request starts and is answered. */
async function siblings(staggers: boolean, ready?: () => Promise<void>) {
	const { faux, feature } = fauxModel();
	const owners = new WeakMap<ChildRun, PreparedChild>();
	const runs: ChildRun[] = [];
	for (let n = 0; n < 2; n++) {
		const one = await prepareChild("lean", "lean", undefined, { id: `child-example-${n}` });
		prepared.push(one);
		const run = childRunOf(one, { identity: { staggers, cacheTtlMs: 300_000, promptCacheKey: "shard-stagger" } });
		if (ready) run.ready = ready;
		owners.set(run, one);
		runs.push(run);
	}
	const pool = new RustPoolExecutor({ runHostParent: (run) => hostParentOf(owners.get(run)!, feature) });
	pools.push(pool);
	setCurrentSession("parent-session-example", prepared[0].fx.cwd);
	const log: string[] = [];
	let siblingAsks: () => void = () => undefined;
	const siblingAsked = new Promise<void>((resolve) => (siblingAsks = resolve));
	const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
	faux.setResponses(
		Array.from({ length: 6 }, () => async () => {
			const who = `request-${log.filter((entry) => !entry.endsWith("-answered")).length}`;
			log.push(who);
			if (who === "request-1") siblingAsks();
			// The first request's first bytes come late: a sibling that did not wait would ask meanwhile, which ends the wait.
			if (who === "request-0") await Promise.race([siblingAsked, after(400)]);
			log.push(`${who}-answered`);
			return fauxAssistantMessage("Done: ok");
		}),
	);
	const outcomes = await Promise.all(runs.map((run) => pool.execute(run)));
	return { log, outcomes };
}

describe.runIf(hostRuns)("siblings of one prompt-cache key in the runtime", () => {
	it("the second child's first request waits for the first response bytes of the first one's", async () => {
		const { log, outcomes } = await siblings(true);
		expect(outcomes.map((outcome) => outcome.error)).toEqual([undefined, undefined]);
		expect(log.indexOf("request-1")).toBeGreaterThan(-1);
		// The wait ends with the leader's first bytes, which come with its answer here: the sibling asks after it.
		expect(log.indexOf("request-1")).toBeGreaterThan(log.indexOf("request-0-answered"));
	}, 120_000);

	it("a run that does not stagger asks at once, whatever its sibling does", async () => {
		const { log, outcomes } = await siblings(false);
		expect(outcomes.map((outcome) => outcome.error)).toEqual([undefined, undefined]);
		expect(log.indexOf("request-1")).toBeLessThan(log.indexOf("request-0-answered"));
	}, 120_000);

	it("the pool does not apply the launcher's wait: the runtime's gate is the only one a pooled child passes", async () => {
		let asked = 0;
		// A launcher gate that never opens: a pooled child that awaited it would hang.
		const never = () => {
			asked += 1;
			return new Promise<void>(() => undefined);
		};
		const { log, outcomes } = await siblings(true, never);
		expect(outcomes.map((outcome) => outcome.error)).toEqual([undefined, undefined]);
		expect(asked).toBe(0);
		// The runtime's own gate still held the second child until the first one's first bytes.
		expect(log.indexOf("request-1")).toBeGreaterThan(log.indexOf("request-0-answered"));
	}, 120_000);
});
