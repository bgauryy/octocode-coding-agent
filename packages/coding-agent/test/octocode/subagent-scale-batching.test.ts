import fs from "node:fs";
import path from "node:path";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { afterEach, describe, expect, it } from "vitest";
import { sessionChildren } from "../../src/octocode/child-sessions/session-children.ts";
import { noticedLines } from "../../src/octocode/memory/file/candidates.ts";
import { createProvenance } from "../../src/octocode/permission/provenance.ts";
import { CHILD_EXPOSURE_EVENT } from "../../src/octocode/permission/provenance/exposure.ts";
import { recordChildReports } from "../../src/octocode/permission/provenance/reports.ts";
import { fenceUntrusted } from "../../src/octocode/shared/fence.ts";
import { AGENT_RESULT_TYPE } from "../../src/octocode/shared/messages.ts";
import {
	DEFAULT_MAX_POOL_SUBAGENTS,
	MAX_POOL_SUBAGENTS_ENV,
	maxPoolSubagents,
} from "../../src/octocode/subagents/concurrency.ts";
import {
	pooledShellSemaphore,
	setPooledShellSemaphore,
	type SubagentExecutor,
	SubagentRouter,
} from "../../src/octocode/subagents/executor.ts";
import { ReportQueue } from "../../src/octocode/subagents/handoff.ts";
import { ReportReceipts } from "../../src/octocode/subagents/handoff/receipts.ts";
import {
	defaultShellConcurrency,
	POOL_SHELL_CONCURRENCY_ENV,
	ShellSemaphore,
} from "../../src/octocode/subagents/pool/shell-semaphore.ts";
import { defaultRateGateJitter, RATE_GATE_MAX_JITTER_MS, StartGate } from "../../src/octocode/subagents/rate-gate.ts";
import { Slots } from "../../src/octocode/subagents/slots.ts";
import {
	buildWaveDigest,
	MAX_WAVE_DIGEST_BYTES,
	WAVE_DIGEST_THRESHOLD,
} from "../../src/octocode/subagents/wave-digest.ts";
import { PoolTeamMux } from "../../src/octocode/team/pool-mux.ts";
import { TeamStore } from "../../src/octocode/team/store.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { resetOctocodeEnv, tmp } from "./helpers.ts";

afterEach(() => {
	setPooledShellSemaphore(undefined);
	resetOctocodeEnv();
});

describe("DualSlots and pool concurrency configuration", () => {
	it("defaults maxPoolSubagents to 64 and clamps OCTOCODE_MAX_POOL_SUBAGENTS into 1..256", () => {
		expect(DEFAULT_MAX_POOL_SUBAGENTS).toBe(64);
		expect(maxPoolSubagents({})).toBe(64);
		expect(maxPoolSubagents({ [MAX_POOL_SUBAGENTS_ENV]: "100" })).toBe(100);
		expect(maxPoolSubagents({ [MAX_POOL_SUBAGENTS_ENV]: "999" })).toBe(256);
		expect(maxPoolSubagents({ [MAX_POOL_SUBAGENTS_ENV]: "0" }, 48)).toBe(48);
	});

	it("separates 64 pooled slots from process slots so pooled waves never starve on processSlots", async () => {
		const slots = new Slots(
			() => 2,
			() => 64,
		);
		const processLane = slots.lane(false);
		const poolLane = slots.lane(true);

		expect(processLane.tryTake()).toBe(true);
		expect(processLane.tryTake()).toBe(true);
		expect(processLane.tryTake()).toBe(false);

		// Even with all process slots saturated, 64 pooled runs acquire immediately.
		for (let i = 0; i < 64; i++) {
			expect(poolLane.tryTake()).toBe(true);
		}
		expect(poolLane.tryTake()).toBe(false);

		poolLane.give();
		expect(poolLane.tryTake()).toBe(true);
		for (let i = 0; i < 64; i++) poolLane.give();
		processLane.give();
		processLane.give();

		const poolStub: SubagentExecutor = {
			kind: "rust-pool",
			available: () => true,
			execute: async () => ({
				text: "ok",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
		};
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: poolStub });
		expect(router.willDispatchToPool({ name: "lean", description: "", prompt: "", lean: true })).toBe(true);
		expect(router.willDispatchToPool({ name: "implementer", description: "", prompt: "" })).toBe(false);
		expect(
			router.willDispatchToPool({ name: "lean", description: "", prompt: "", lean: true }, { isolate: true }),
		).toBe(true);
		expect(router.willDispatchToPool({ name: "implementer", description: "", prompt: "" }, { isolate: true })).toBe(
			true,
		);
		await router.close();
	});
});

describe("StartGate wakeup jitter and ShellSemaphore", () => {
	it("adds 0 ms when idle and spreads 64 rate-limited waiters across 0..1500 ms after cooldown", () => {
		let remaining = 0;
		const gate = new StartGate({ remainingMs: () => remaining }, defaultRateGateJitter);
		expect(gate.holds({ model: "anthropic/claude-haiku" })()).toBe(0);

		remaining = 2_000;
		const spreads = Array.from({ length: 64 }, () => {
			const held = gate.holds({ model: "anthropic/claude-haiku" });
			return held() - remaining;
		});
		expect(spreads.every((ms) => ms >= 0 && ms <= RATE_GATE_MAX_JITTER_MS)).toBe(true);
		expect(new Set(spreads).size).toBeGreaterThan(8);
	});

	it("bounds simultaneous pooled shell executions and cancels queued waiters cleanly", async () => {
		expect(defaultShellConcurrency({}, 16)).toBe(8);
		expect(defaultShellConcurrency({ [POOL_SHELL_CONCURRENCY_ENV]: "12" }, 16)).toBe(12);

		const semaphore = new ShellSemaphore(4);
		setPooledShellSemaphore(semaphore);
		expect(pooledShellSemaphore()).toBe(semaphore);

		let running = 0;
		let peak = 0;
		const releases: Array<() => void> = [];
		for (let i = 0; i < 4; i++) {
			releases.push(await semaphore.acquire());
		}
		expect(semaphore.active).toBe(4);

		const controller = new AbortController();
		const cancelled = semaphore.acquire(controller.signal);
		controller.abort();
		await expect(cancelled).rejects.toThrow(/Cancelled while waiting for a pooled shell execution slot/);
		expect(semaphore.queued).toBe(0);

		for (const release of releases) release();
		expect(semaphore.active).toBe(0);

		await Promise.all(
			Array.from({ length: 40 }, async () => {
				const release = await semaphore.acquire();
				running += 1;
				if (running > peak) peak = running;
				await Promise.resolve();
				running -= 1;
				release();
			}),
		);
		expect(peak).toBeLessThanOrEqual(4);
		expect(semaphore.active).toBe(0);
	});
});

describe("PoolTeamMux batched presence over workspaces.db", () => {
	it("coalesces 100 joins, 300 heartbeats and 100 retirements into single-transaction batches without SQLITE_BUSY", async () => {
		const root = fs.realpathSync(tmp("octocode-pool-mux-"));
		process.env.OCTOCODE_HOME = path.join(root, "home");
		const dbFile = path.join(root, "agent.db");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(cwd, { recursive: true });

		const store = TeamStore.open(cwd, dbFile);
		store.lifecycle = { activationId: "act-1", sessionId: "sess-parent", cwd };
		const mux = new PoolTeamMux(store);
		const now = Date.now();

		for (let i = 0; i < 100; i++) {
			const id = `pool-agent-${String(i + 1).padStart(3, "0")}`;
			const base: Member = {
				id,
				role: "researcher",
				parentId: "main-01",
				pid: process.pid,
				status: "working",
				goal: `inspect slice ${i + 1}`,
				joinedAt: now,
				updatedAt: now,
				toolCalls: 0,
				input: 0,
				cacheRead: 0,
				cacheWrite: 0,
				output: 0,
				cost: 0,
				unpriced: false,
			};
			mux.upsert(base);
			for (let tick = 1; tick <= 3; tick++) {
				mux.upsert({
					...base,
					updatedAt: now + tick * 10,
					toolCalls: tick,
					input: tick * 100,
					output: tick * 25,
				});
			}
		}

		// 400 logical updates coalesced to 100 member rows in 1 transaction!
		await mux.flush();
		expect(mux.committedBatches).toBe(1);
		const listed = store.list(now + 50);
		expect(listed).toHaveLength(100);
		expect(listed[0]?.toolCalls).toBe(3);

		const cursorBeforeRetire = store.presence.head();
		for (let i = 0; i < 100; i++) {
			const id = `pool-agent-${String(i + 1).padStart(3, "0")}`;
			mux.retire(id, { now: now + 100, owner: { pid: process.pid }, reason: "completed" });
		}
		await mux.close();
		expect(mux.committedBatches).toBe(2);
		expect(store.list(now + 150)).toHaveLength(0);

		const deleteEvents = store.presence.since(cursorBeforeRetire).filter((event) => event.type === "delete");
		expect(deleteEvents).toHaveLength(100);
		store.close();
	});
});

describe("waveDigest < 12 KiB batching and lossless downstream consumers", () => {
	it("collapses 100 background reports under 12 KiB while preserving receipts, sessionChildren, Noticed: and Provenance taint", async () => {
		const root = fs.realpathSync(tmp("octocode-wave-digest-"));
		const f = fakeHost();
		const provenance = createProvenance();
		recordChildReports(f.api, provenance, { shutdown: async () => undefined }, false);

		const queue = new ReportQueue(f.api);
		const startEntries: unknown[] = [];
		const batchReports = Array.from({ length: 100 }, (_, index) => {
			const id = `researcher-${String(index + 1).padStart(3, "0")}`;
			const reportId = `rep-${String(index + 1).padStart(3, "0")}`;
			const scratch = path.join(root, "scratch", id);
			const sessionDir = path.join(scratch, "session");
			const transcript = path.join(sessionDir, `2026-12-01_${id}.jsonl`);
			const reportPath = path.join(scratch, "report.md");
			fs.mkdirSync(sessionDir, { recursive: true });
			fs.writeFileSync(transcript, "");
			fs.writeFileSync(reportPath, `# Full report for ${id}\n${"detail line\n".repeat(40)}`);

			const outcome = index === 7 ? ("blocked" as const) : ("done" as const);
			const extraSignal =
				index === 3
					? "\nNoticed: workspaces.db requires single-writer batching at 100 agents"
					: index === 7
						? "\nAsk user: grant access to staging bucket?"
						: "";
			const body = `${outcome}\nInspected module ${index + 1} thoroughly and verified invariants.${extraSignal}`;

			startEntries.push(
				{
					type: "message",
					id: `call-msg-${index}`,
					parentId: null,
					timestamp: new Date().toISOString(),
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", id: `tc-${index}`, name: "agent", arguments: { task: "go", background: true } },
						],
					},
				},
				{
					type: "message",
					id: `start-msg-${index}`,
					parentId: `call-msg-${index}`,
					timestamp: new Date().toISOString(),
					message: {
						role: "toolResult",
						toolCallId: `tc-${index}`,
						toolName: "agent",
						isError: false,
						content: [{ type: "text", text: `Started ${id}` }],
						details: {
							id,
							runId: `run-${index}`,
							profile: "researcher",
							goal: `slice ${index + 1}`,
							status: "background",
							session: { id, dir: sessionDir },
						},
					},
				},
			);

			return {
				reportId,
				wake: true,
				content: fenceUntrusted(`Background subagent ${id} reported ${outcome}`, body),
				details: {
					id,
					runId: `run-${index}`,
					profile: "researcher",
					goal: `slice ${index + 1}`,
					status: "done" as const,
					outcome,
					summary: `Done · slice ${index + 1}`,
					session: { id, dir: sessionDir, file: transcript },
					reportArtifact: { path: reportPath, sha256: "a".repeat(64), bytes: 512 },
				},
			};
		});

		expect(batchReports.length).toBeGreaterThan(WAVE_DIGEST_THRESHOLD);
		const direct = buildWaveDigest(batchReports);
		expect(Buffer.byteLength(direct.report.content, "utf8")).toBeLessThanOrEqual(MAX_WAVE_DIGEST_BYTES);
		expect(direct.details.waveCount).toBe(100);
		expect(direct.details.waveReports).toHaveLength(100);
		expect(
			noticedLines(direct.report.content).some((line) =>
				line.includes("workspaces.db requires single-writer batching"),
			),
		).toBe(true);

		// Mark child #42 as exposed to untrusted web content before delivering the wave.
		f.api.channels.emit(CHILD_EXPOSURE_EVENT, { child: "researcher-042", exposed: true });

		for (const item of batchReports) queue.add(item);
		queue.flush();

		expect(f.sent).toHaveLength(1);
		const delivered = f.sent[0];
		expect(delivered.message.customType).toBe(AGENT_RESULT_TYPE);
		expect(Buffer.byteLength(String(delivered.message.content), "utf8")).toBeLessThanOrEqual(MAX_WAVE_DIGEST_BYTES);

		const waveEntry = {
			type: "custom_message",
			id: "wave-entry-1",
			parentId: "start-msg-99",
			timestamp: new Date().toISOString(),
			customType: AGENT_RESULT_TYPE,
			content: delivered.message.content,
			display: true,
			details: delivered.message.details,
		};

		// 1. ReportReceipts acknowledges all 100 individual reportIds from the single wave entry.
		const receipts = new ReportReceipts();
		receipts.scan({
			getSessionFile: () => undefined,
			getEntries: () => [waveEntry] as never,
			getEntryCount: () => 1,
		});
		for (const item of batchReports) {
			expect(receipts.has(item.reportId)).toBe(true);
		}

		// 2. sessionChildren updates all 100 children from "background" to "done" with their outcomes and transcripts.
		const reconstructed = sessionChildren([...startEntries, waveEntry]);
		expect(reconstructed).toHaveLength(100);
		expect(reconstructed.every((child) => child.status === "done" && Boolean(child.transcript))).toBe(true);
		expect(reconstructed[7]?.outcome).toBe("blocked");

		// 3. Provenance records child #42's untrusted exposure when message_end fires on the wave message.
		const ctx = fakeCtx({ cwd: root });
		await f.emit(
			"message_end",
			{
				type: "message_end",
				message: {
					role: "custom",
					customType: AGENT_RESULT_TYPE,
					content: delivered.message.content,
					details: delivered.message.details,
					timestamp: Date.now(),
				},
			},
			ctx,
		);
		expect(provenance.exposed()).toBe(true);
	});
});
