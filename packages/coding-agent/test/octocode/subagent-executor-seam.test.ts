import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { transcripts } from "../../../db/src/api.ts";
import { getPackageDir } from "../../src/config.ts";
import { loadSessionFile } from "../../src/core/session-manager/file-reader.ts";
import {
	defaultSubagentRouter,
	isPoolEligibleRun,
	openPooledRunHarness,
	parseSubagentEngineMode,
	resolveSubagentEngineMode,
	setSubagentRouter,
	SUBAGENT_ENGINE_ENV,
	type SubagentExecutor,
	SubagentRouter,
} from "../../src/octocode/subagents/executor.ts";
import { buildRunCapabilityLease, ChildGateBridge } from "../../src/octocode/subagents/pool/gate-bridge.ts";
import { PooledSessionSink } from "../../src/octocode/subagents/pool/session-sink.ts";
import { runSubagent } from "../../src/octocode/subagents/process.ts";
import type { SubagentOutcome } from "../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { resetOctocodeEnv, tmp } from "./helpers.ts";

const STANDARD_CLI = {
	command: process.execPath,
	prefix: [path.join(getPackageDir(), "src", "cli.ts")],
};

const SCRIPTED_CLI = {
	command: process.execPath,
	prefix: ["/tmp/stand-in-octocode"],
};

const ZERO_USAGE = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const LEAN_PROFILE: AgentProfile = {
	name: "lean",
	description: "lean worker",
	prompt: "Work fast.",
	lean: true,
	tools: "bash,file,web,coordinate,sendMessage",
};

const READONLY_PROFILE: AgentProfile = {
	name: "researcher",
	description: "read-only researcher",
	prompt: "Investigate only.",
	readOnly: true,
	mcpServers: ["octocode"],
};

const IMPLEMENTER_PROFILE: AgentProfile = {
	name: "implementer",
	description: "writes repository code",
	prompt: "Implement changes.",
	mcpServers: ["octocode"],
};

const BROWSER_PROFILE: AgentProfile = {
	name: "browser",
	description: "browser driver",
	prompt: "Drive browser.",
	readOnly: true,
	tools: "mcp__browser__open,web",
};

function makeRun(overrides: Partial<ChildRun> = {}): ChildRun {
	return {
		task: "inspect target",
		args: [],
		cwd: tmp("octocode-seam-cwd-"),
		profile: READONLY_PROFILE,
		identity: { id: "researcher-01", scratch: tmp("octocode-seam-scratch-") },
		onProgress: () => undefined,
		...overrides,
	};
}

function stubExecutor(kind: SubagentExecutor["kind"], isAvailable = true): SubagentExecutor & { calls: number } {
	return {
		kind,
		calls: 0,
		available: () => isAvailable,
		async execute(): Promise<SubagentOutcome> {
			this.calls += 1;
			return { text: `handled-by-${kind}`, outcome: "done", usage: ZERO_USAGE };
		},
	};
}

afterEach(() => {
	setSubagentRouter(undefined);
	resetOctocodeEnv();
});

describe("SubagentRouter and engine selection", () => {
	it("parses and resolves engine modes with environment precedence", () => {
		expect(parseSubagentEngineMode(undefined)).toBe("auto");
		expect(parseSubagentEngineMode(" RUST-POOL ")).toBe("rust-pool");
		expect(() => parseSubagentEngineMode("bogus")).toThrow(/Invalid OCTOCODE_SUBAGENT_ENGINE/);

		expect(resolveSubagentEngineMode("node-pool", {})).toBe("node-pool");
		expect(resolveSubagentEngineMode("node-pool", { [SUBAGENT_ENGINE_ENV]: "rust-pool" })).toBe("rust-pool");
	});

	it("routes eligible lean and read-only runs through rust-pool -> node-pool -> process in auto mode", () => {
		const rust = stubExecutor("rust-pool", true);
		const node = stubExecutor("node-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, nodePool: node, processExecutor: proc });

		expect(router.select(makeRun({ profile: LEAN_PROFILE }), STANDARD_CLI).kind).toBe("rust-pool");
		expect(
			router.select(
				makeRun({ profile: READONLY_PROFILE, identity: { id: "r-1", mcpOnly: ["octocode"] } }),
				STANDARD_CLI,
			).kind,
		).toBe("rust-pool");

		const withoutRust = new SubagentRouter({
			mode: "auto",
			env: {},
			rustPool: stubExecutor("rust-pool", false),
			nodePool: node,
			processExecutor: proc,
		});
		expect(withoutRust.select(makeRun({ profile: LEAN_PROFILE }), STANDARD_CLI).kind).toBe("node-pool");

		const withoutPools = new SubagentRouter({ mode: "auto", env: {}, processExecutor: proc });
		expect(withoutPools.select(makeRun({ profile: LEAN_PROFILE }), STANDARD_CLI).kind).toBe("process");
	});

	it("routes isolated, write-capable, browser, desktop, hooked, custom-MCP and scripted CLI runs to process", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		expect(isPoolEligibleRun(makeRun({ profile: READONLY_PROFILE }), SCRIPTED_CLI)).toBe(false);
		expect(router.select(makeRun({ profile: READONLY_PROFILE }), SCRIPTED_CLI).kind).toBe("process");

		expect(router.select(makeRun({ profile: IMPLEMENTER_PROFILE }), STANDARD_CLI).kind).toBe("process");
		expect(router.select(makeRun({ profile: BROWSER_PROFILE }), STANDARD_CLI).kind).toBe("process");
		expect(
			router.select(
				makeRun({
					profile: READONLY_PROFILE,
					identity: { id: "iso-1", isolation: { path: "/tmp/wt", repo: "/tmp/repo", cwd: "/tmp/wt" } },
				}),
				STANDARD_CLI,
			).kind,
		).toBe("rust-pool");
		expect(
			router.select(
				makeRun({ profile: READONLY_PROFILE, identity: { id: "hook-1", hooks: "decisions" } }),
				STANDARD_CLI,
			).kind,
		).toBe("process");
		expect(
			router.select(
				makeRun({
					profile: { ...READONLY_PROFILE, permissions: ["desktop.control"] },
					identity: { id: "desk-1", desktopApps: ["Terminal"] },
				}),
				STANDARD_CLI,
			).kind,
		).toBe("process");
		expect(
			router.select(
				makeRun({ profile: READONLY_PROFILE, identity: { id: "mcp-1", mcpNamed: ["custom-db"] } }),
				STANDARD_CLI,
			).kind,
		).toBe("process");
	});

	it("fails loudly when rust-pool or node-pool is explicitly requested while unavailable", async () => {
		const router = new SubagentRouter({
			mode: "rust-pool",
			env: {},
			rustPool: stubExecutor("rust-pool", false),
			processExecutor: stubExecutor("process", true),
		});
		expect(() => router.select(makeRun({ profile: LEAN_PROFILE }), STANDARD_CLI)).toThrow(
			/Rust agent pool is not available/,
		);

		const active = stubExecutor("node-pool", true);
		setSubagentRouter(new SubagentRouter({ mode: "node-pool", env: {}, nodePool: active }));
		expect(defaultSubagentRouter()).toBeDefined();
		const outcome = await runSubagent(makeRun({ profile: LEAN_PROFILE }));
		expect(outcome.text).toBe("handled-by-node-pool");
		expect(active.calls).toBe(1);
	});
});

describe("ChildGateBridge isolation and policy enforcement", () => {
	it("isolates FileGuard state per child so Sibling A's read never authorizes Sibling B's write", () => {
		const cwd = tmp("octocode-guard-iso-");
		const sharedFile = path.join(cwd, "shared.txt");
		fs.writeFileSync(sharedFile, "line one\nline two\n");

		const siblingA = new ChildGateBridge({ cwd, identity: { id: "lean-a" }, profile: LEAN_PROFILE });
		const siblingB = new ChildGateBridge({ cwd, identity: { id: "lean-b" }, profile: LEAN_PROFILE });

		siblingA.recordFileRead(sharedFile);
		expect(siblingA.checkFileMutation(sharedFile, "write", "shared.txt")).toBeUndefined();
		expect(siblingB.checkFileMutation(sharedFile, "write", "shared.txt")).toContain(
			"shared.txt already exists and was not read in this session",
		);

		siblingA.close();
		siblingB.close();
	});

	it("enforces readOnlyRoleRefusal on repo mutations while allowing scratch writes, loop-guarding and exposure", async () => {
		const cwd = fs.realpathSync(tmp("octocode-readonly-cwd-"));
		const scratch = fs.realpathSync(tmp("octocode-readonly-scratch-"));
		const repoFile = path.join(cwd, "src.ts");
		fs.writeFileSync(repoFile, "export const x = 1;\n");

		const exposures: Array<[string, boolean]> = [];
		const bridge = new ChildGateBridge({
			cwd,
			identity: { id: "researcher-1", scratch },
			profile: READONLY_PROFILE,
			maxIdenticalCalls: 2,
			host: {
				permission: {
					allows: () => true,
					relayedAllow: () => undefined,
					adopt: () => undefined,
					relayNote: () => undefined,
				},
				exposure: (id, exposed) => exposures.push([id, exposed]),
			},
		});

		expect(bridge.lease.localResearchPreauthorized).toBe(true);
		bridge.recordFileRead(repoFile);
		expect(bridge.checkFileMutation(repoFile, "write", "src.ts")).toContain("read-only role");

		const scratchNote = path.join(scratch, "findings.md");
		expect(bridge.checkFileMutation(scratchNote, "write", "findings.md")).toBeUndefined();

		const bashWrite = await bridge.authorizeToolCall({
			toolCallId: "c-1",
			toolName: "bash",
			input: { command: "rm -rf src.ts" },
		});
		expect(bashWrite.allowed).toBe(false);
		expect(bashWrite.reason).toContain("read-only role");

		const call = { toolCallId: "c-2", toolName: "bash", input: { command: "git status" } };
		expect((await bridge.authorizeToolCall(call)).allowed).toBe(true);
		expect((await bridge.authorizeToolCall(call)).allowed).toBe(true);
		const third = await bridge.authorizeToolCall(call);
		expect(third.allowed).toBe(false);
		expect(third.reason).toContain("Loop guard");

		bridge.markExposed();
		bridge.markExposed();
		expect(exposures).toEqual([["researcher-1", true]]);

		const hookedLease = buildRunCapabilityLease({
			cwd,
			identity: { id: "r-2", hooks: "decisions" },
			profile: READONLY_PROFILE,
		});
		expect(hookedLease.localResearchPreauthorized).toBe(false);
		bridge.close();
	});
});

describe("PooledSessionSink SessionCodec fidelity and resume", () => {
	it("encodes v3 child transcripts via SessionCodec, reloads cleanly and coalesces mirror sync on close", async () => {
		const root = fs.realpathSync(tmp("octocode-sink-root-"));
		process.env.OCTOCODE_HOME = path.join(root, "home");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(cwd, { recursive: true });
		const scratch = path.join(root, "scratch", "child-01");

		const harness = openPooledRunHarness(
			{
				cwd,
				profile: LEAN_PROFILE,
				identity: { id: "child-01", goal: "audit module", scratch },
			},
			{ sink: { syncMirror: true, awaitMirrorOnClose: true } },
		);

		harness.sink.appendMessage(
			{ role: "user", content: [{ type: "text", text: "Check src/index.ts" }], timestamp: 1_700_000_000_000 },
			{ origin: "api" },
		);
		harness.sink.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Done: checked src/index.ts." }],
			api: "openai-responses",
			provider: "faux",
			model: "faux-small",
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: 1_700_000_000_100,
		});
		await harness.close();

		const loaded = loadSessionFile(harness.sink.sessionFile);
		expect(loaded.entries).toHaveLength(4);
		expect(loaded.entries[0]).toMatchObject({ type: "session", version: 3, id: "child-01", cwd });
		expect(loaded.entries[1]).toMatchObject({ type: "session_info", name: "audit module", source: "goal" });
		expect(loaded.entries[2]).toMatchObject({ type: "message", parentId: loaded.entries[1]?.id });
		expect(loaded.entries[3]).toMatchObject({ type: "message", parentId: loaded.entries[2]?.id });

		const mirrored = transcripts.stamp(sharedAgentDb().mirror.db, "child-01");
		expect(mirrored?.file).toBe(fs.realpathSync(harness.sink.sessionFile));

		const resumed = new PooledSessionSink({
			cwd,
			identity: { id: "child-01", sessionId: "child-01", scratch },
			syncMirror: false,
		});
		expect(resumed.resumed).toBe(true);
		expect(resumed.leafId).toBe(loaded.entries[3]?.id);
		const followUp = resumed.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Follow up question" }],
			timestamp: 1_700_000_000_200,
		});
		expect(followUp.parentId).toBe(loaded.entries[3]?.id);
		await resumed.close();

		const reloaded = loadSessionFile(resumed.sessionFile);
		expect(reloaded.entries).toHaveLength(5);
	});
});
