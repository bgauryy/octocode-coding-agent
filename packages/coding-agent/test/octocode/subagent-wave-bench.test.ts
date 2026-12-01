import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPackageDir } from "../../src/config.ts";
import { loadSessionFile } from "../../src/core/session-manager/file-reader.ts";
import { openPooledRunHarness, type SubagentExecutor, SubagentRouter } from "../../src/octocode/subagents/executor.ts";
import type { SubagentOutcome } from "../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
import { resetOctocodeEnv, tmp } from "./helpers.ts";

const STANDARD_CLI = {
	command: process.execPath,
	prefix: [path.join(getPackageDir(), "src", "cli.ts")],
};

const READONLY_PROFILE: AgentProfile = {
	name: "researcher",
	description: "parallel researcher",
	prompt: "Inspect assigned slice.",
	readOnly: true,
	mcpServers: ["octocode"],
};

const ZERO_USAGE = {
	input: 32,
	output: 16,
	cacheRead: 24,
	cacheWrite: 0,
	totalTokens: 72,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

afterEach(() => {
	resetOctocodeEnv();
});

describe("parallel pooled subagent wave harness (N = 1, 10, 50, 100)", () => {
	for (const waveSize of [1, 10, 50, 100] as const) {
		it(`executes a wave of N=${waveSize} isolated pooled subagents with full SessionCodec transcripts and bounded heap`, async () => {
			const root = fs.realpathSync(tmp(`octocode-wave-${waveSize}-`));
			const cwd = path.join(root, "workspace");
			fs.mkdirSync(cwd, { recursive: true });
			const probeFile = path.join(cwd, "target.ts");
			fs.writeFileSync(probeFile, "export const wave = true;\n");

			let active = 0;
			let peakActive = 0;
			const barrier =
				waveSize > 1
					? (() => {
							let arrived = 0;
							let release!: () => void;
							const gate = new Promise<void>((resolve) => {
								release = resolve;
							});
							return {
								async enter(): Promise<void> {
									arrived += 1;
									if (arrived === waveSize) release();
									await gate;
								},
							};
						})()
					: undefined;

			const baselineHeap = process.memoryUsage().heapUsed;
			let peakHeapDeltaBytes = 0;

			const poolExecutor: SubagentExecutor = {
				kind: "rust-pool",
				available: () => true,
				async execute(run: ChildRun): Promise<SubagentOutcome> {
					active += 1;
					if (active > peakActive) peakActive = active;
					const harness = openPooledRunHarness(run, { sink: { syncMirror: false } });
					try {
						const decision = await harness.bridge.authorizeToolCall({
							toolCallId: `${run.identity.id}-call-1`,
							toolName: "bash",
							input: { command: "git status" },
						});
						expect(decision.allowed).toBe(true);
						harness.bridge.recordFileRead(probeFile);

						harness.sink.appendMessage(
							{ role: "user", content: [{ type: "text", text: run.task }], timestamp: 1_700_000_000_000 },
							{ origin: "api" },
						);
						await barrier?.enter();
						const currentDelta = Math.max(0, process.memoryUsage().heapUsed - baselineHeap);
						if (currentDelta > peakHeapDeltaBytes) peakHeapDeltaBytes = currentDelta;

						const summary = `done\nSlice ${run.identity.id} verified target.ts.`;
						harness.sink.appendMessage({
							role: "assistant",
							content: [{ type: "text", text: summary }],
							api: "openai-responses",
							provider: "faux",
							model: "faux-small",
							usage: ZERO_USAGE,
							stopReason: "stop",
							timestamp: 1_700_000_000_100,
						});
						run.settled?.();
						return { text: summary, outcome: "done", usage: ZERO_USAGE };
					} finally {
						active -= 1;
						await harness.close();
					}
				},
			};

			const router = new SubagentRouter({
				mode: "auto",
				env: {},
				rustPool: poolExecutor,
			});

			const runs: ChildRun[] = Array.from({ length: waveSize }, (_, index) => {
				const id = `researcher-${String(index + 1).padStart(3, "0")}`;
				return {
					task: `Inspect slice ${index + 1}`,
					args: [],
					cwd,
					profile: READONLY_PROFILE,
					identity: {
						id,
						goal: `slice ${index + 1}`,
						scratch: path.join(root, "scratch", id),
						mcpOnly: ["octocode"],
					},
					onProgress: () => undefined,
				};
			});

			const outcomes = await Promise.all(runs.map((run) => router.select(run, STANDARD_CLI).execute(run)));
			expect(outcomes).toHaveLength(waveSize);
			expect(peakActive).toBe(waveSize);
			expect(outcomes.every((item) => item.outcome === "done")).toBe(true);
			// 100 concurrent ChildGateBridge + PooledSessionSink instances stay well below a single 85 MiB child process.
			expect(peakHeapDeltaBytes).toBeLessThan(64 * 1024 * 1024);

			for (const run of runs) {
				const sessionDir = path.join(run.identity.scratch!, "session");
				const files = fs.readdirSync(sessionDir).filter((entry) => entry.endsWith(".jsonl"));
				expect(files).toHaveLength(1);
				const [firstFile] = files;
				expect(firstFile).toBeDefined();
				const loaded = loadSessionFile(path.join(sessionDir, firstFile ?? ""));
				expect(loaded.entries).toHaveLength(4);
			}

			await router.close();
		});
	}
});
