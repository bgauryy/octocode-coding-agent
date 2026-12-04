import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPackageDir } from "../../src/config.ts";
import { RustRuntimeMissingError } from "../../src/core/rust-core/napi-bridge.ts";
import {
	defaultSubagentRouter,
	isPoolEligibleRun,
	parseSubagentEngineMode,
	resolveSubagentEngineMode,
	setSubagentRouter,
	SUBAGENT_ENGINE_ENV,
	type SubagentExecutor,
	SubagentRouter,
} from "../../src/octocode/subagents/executor.ts";
import { buildRunCapabilityLease } from "../../src/octocode/subagents/pool/run-lease.ts";
import { runSubagent } from "../../src/octocode/subagents/process.ts";
import type { SubagentOutcome } from "../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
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
		expect(parseSubagentEngineMode(" PROCESS ")).toBe("process");
		expect(() => parseSubagentEngineMode("bogus")).toThrow(/Invalid OCTOCODE_SUBAGENT_ENGINE/);
		// The engines that were removed are not modes any more.
		for (const gone of ["node-pool", "rust-pool"]) expect(() => parseSubagentEngineMode(gone)).toThrow(/auto, process/);

		expect(resolveSubagentEngineMode("process", {})).toBe("process");
		expect(resolveSubagentEngineMode("process", { [SUBAGENT_ENGINE_ENV]: "auto" })).toBe("auto");
	});

	it("routes eligible lean, read-only and write-capable runs to the pool in auto mode", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		expect(router.select(makeRun({ profile: LEAN_PROFILE }), STANDARD_CLI).kind).toBe("rust-pool");
		expect(
			router.select(
				makeRun({ profile: READONLY_PROFILE, identity: { id: "r-1", mcpOnly: ["octocode"] } }),
				STANDARD_CLI,
			).kind,
		).toBe("rust-pool");
		expect(router.select(makeRun({ profile: IMPLEMENTER_PROFILE }), STANDARD_CLI).kind).toBe("rust-pool");

		// No pool registered at all (a test seam): everything is a process.
		const withoutPool = new SubagentRouter({ mode: "auto", env: {}, processExecutor: proc });
		expect(withoutPool.select(makeRun({ profile: LEAN_PROFILE }), STANDARD_CLI).kind).toBe("process");
	});

	it("routes browser, desktop and scripted CLI runs to process", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		expect(isPoolEligibleRun(makeRun({ profile: READONLY_PROFILE }), SCRIPTED_CLI)).toBe(false);
		expect(router.select(makeRun({ profile: READONLY_PROFILE }), SCRIPTED_CLI).kind).toBe("process");
		expect(router.select(makeRun({ profile: BROWSER_PROFILE }), STANDARD_CLI).kind).toBe("process");
		expect(
			router.select(
				makeRun({
					profile: { ...READONLY_PROFILE, permissions: ["desktop.control"] },
					identity: { id: "desk-1", desktopApps: ["Terminal"] },
				}),
				STANDARD_CLI,
			).kind,
		).toBe("process");
	});

	it("fails loudly, naming `yarn build:rust`, when a run the pool would take finds it unavailable", async () => {
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({
			mode: "auto",
			env: {},
			rustPool: stubExecutor("rust-pool", false),
			processExecutor: proc,
		});
		expect(() => router.select(makeRun({ profile: LEAN_PROFILE }), STANDARD_CLI)).toThrow(RustRuntimeMissingError);
		await expect(router.execute(makeRun({ profile: LEAN_PROFILE }))).rejects.toThrow(/yarn build:rust/);
		expect(proc.calls).toBe(0);
		// Runs the pool would not take are unaffected.
		expect(router.select(makeRun({ profile: BROWSER_PROFILE }), STANDARD_CLI).kind).toBe("process");
	});

	it("runSubagent dispatches through the default router to the chosen executor", async () => {
		const active = stubExecutor("rust-pool", true);
		setSubagentRouter(
			new SubagentRouter({ mode: "auto", env: {}, rustPool: active, processExecutor: stubExecutor("process") }),
		);
		expect(defaultSubagentRouter()).toBeDefined();
		const outcome = await runSubagent(makeRun({ profile: LEAN_PROFILE, args: [] }));
		expect(outcome.text).toBe("handled-by-rust-pool");
		expect(active.calls).toBe(1);
	});
});

describe("RunCapabilityLease", () => {
	it("pre-authorizes local research only for a hooks-off child whose mode reads MCP", () => {
		const cwd = tmp("octocode-lease-");
		const plain = buildRunCapabilityLease({ cwd, identity: { id: "r-1" }, profile: READONLY_PROFILE });
		expect(plain).toMatchObject({ readOnly: true, hooks: "off", localResearchPreauthorized: true });
		const hooked = buildRunCapabilityLease({
			cwd,
			identity: { id: "r-2", hooks: "decisions" },
			profile: READONLY_PROFILE,
		});
		expect(hooked.localResearchPreauthorized).toBe(false);
		expect(hooked.hooks).toBe("decisions");
		const lean = buildRunCapabilityLease({ cwd, identity: { id: "l-1", runId: "run-9" }, profile: LEAN_PROFILE });
		expect(lean).toMatchObject({ lean: true, readOnly: false, runId: "run-9", agentId: "l-1" });
	});
});

describe("pool eligibility of team children", () => {
	const background = { id: "mate-1", parentId: "lead-1" };

	it("pools a child that can receive team mail: its run host reads the mail and the runtime steers with it", () => {
		expect(isPoolEligibleRun(makeRun({ identity: background }), STANDARD_CLI)).toBe(true);
		expect(isPoolEligibleRun(makeRun({ identity: { ...background, parentWaits: false } }), STANDARD_CLI)).toBe(true);
		const router = new SubagentRouter({
			mode: "auto",
			env: {},
			rustPool: stubExecutor("rust-pool"),
			processExecutor: stubExecutor("process"),
		});
		expect(router.select(makeRun({ identity: background }), STANDARD_CLI).kind).toBe("rust-pool");
	});

	it("pools a foreground child whose parent waits, and a child with no parent", () => {
		expect(isPoolEligibleRun(makeRun({ identity: { ...background, parentWaits: true } }), STANDARD_CLI)).toBe(true);
		expect(isPoolEligibleRun(makeRun({ identity: { id: "solo-1" } }), STANDARD_CLI)).toBe(true);
	});
});
