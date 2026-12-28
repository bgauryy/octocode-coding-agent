import { setImmediate as nextTurn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import { buildAgentArgs, childSession, childSessionFile } from "../../src/octocode/subagents/process/session.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";
import { prepareChild, type PreparedChild } from "./agent-context/capture.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";
import { hostRuns } from "./run-host/pool-harness.ts";

// Keep the executor and parent alive between waves. Checking its counters alone misses
// closed sessions retained by event callbacks or cancellation listeners.
it.runIf(hostRuns && process.env.OCTOCODE_E2E_SOAK === "1")(
	"releases completed runs before pool shutdown",
	async () => {
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		const { faux, feature } = fauxModel();
		const owners = new WeakMap<ChildRun, PreparedChild>();
		// A collected ChildRun alone does not prove the native stream released its session.
		const sessions: WeakRef<AgentSession>[] = [];
		const pool = new RustPoolExecutor({
			runHostParent: (run) => {
				const parent = hostParentOf(owners.get(run)!, feature);
				return {
					...parent,
					headless: {
						...parent.headless,
						createRuntime: (options) => {
							const create = parent.headless.createRuntime(options);
							return async (input) => {
								const result = await create(input);
								sessions.push(new WeakRef(result.session));
								return result;
							};
						},
					},
				};
			},
		});
		const fixtures: PreparedChild[] = [];
		const files = new Set<string>();
		const refs: WeakRef<ChildRun>[] = [];
		async function runWave(wave: number) {
			faux.setResponses(fixtures.map(() => () => fauxAssistantMessage("Done: finished")));
			const runs = fixtures.map((one, index) => {
				const id = `soak-${wave}-${index}`;
				const run = childRunOf(one, { identity: { id, sessionId: id } });
				run.args = buildAgentArgs(one.profile, "faux/faux-1", childSession(run.identity), []);
				owners.set(run, one);
				refs.push(new WeakRef(run));
				return run;
			});
			const results = await Promise.allSettled(runs.map((run) => pool.execute(run)));
			for (const result of results) {
				if (result.status === "rejected") throw result.reason;
				expect(result.value.error).toBeUndefined();
				expect(result.value.text).toContain("finished");
			}
			for (const run of runs) {
				const file = childSessionFile(childSession(run.identity));
				expect(file).toBeDefined();
				files.add(file!);
			}
			expect(files.size).toBe(refs.length);
			expect(pool.runtime()).toMatchObject({ running: 0, active: 0 });
		}
		try {
			for (let i = 0; i < 12; i++) fixtures.push(await prepareChild("lean", "lean"));
			setCurrentSession("parent-session-example", fixtures[0].fx.cwd);
			for (let wave = 1; wave <= 10; wave++) {
				await runWave(wave);
				await nextTurn();
				gc();
				await nextTurn();
				gc();
				const live = refs.filter((ref) => ref.deref() !== undefined).length;
				const liveSessions = sessions.filter((ref) => ref.deref() !== undefined).length;
				const { rss, heapUsed } = process.memoryUsage();
				console.info("Pool after collection", {
					wave,
					live,
					liveSessions,
					heapMiB: Math.round(heapUsed / 1048576),
					rssMiB: Math.round(rss / 1048576),
				});
				expect(live).toBe(0);
				expect(sessions).toHaveLength(refs.length);
				expect(liveSessions).toBe(0);
			}
		} finally {
			try {
				await pool.close();
			} finally {
				for (const fixture of fixtures) fixture.cleanup();
			}
		}
	},
	180000,
);
