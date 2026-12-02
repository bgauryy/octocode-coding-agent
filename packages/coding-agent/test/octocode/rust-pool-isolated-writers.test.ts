import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPackageDir } from "../../src/config.ts";
import { isPoolEligibleRun, SubagentRouter, type SubagentExecutor } from "../../src/octocode/subagents/executor.ts";
import { buildRunCapabilityLease } from "../../src/octocode/subagents/pool/run-lease.ts";
import type { SubagentOutcome } from "../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
import { emptyUsage } from "../../src/octocode/shared/util.ts";
import { prepareChild } from "./agent-context/capture.ts";
import {
	callThenSay,
	hostRuns,
	type PooledChild,
	poolFor,
	sessionLines,
	turns,
	writeInput,
} from "./run-host/pool-harness.ts";
import { childRunOf } from "./run-host/harness.ts";

const STANDARD_CLI = { command: process.execPath, prefix: [path.join(getPackageDir(), "src", "cli.ts")] };
const SCRIPTED_CLI = { command: process.execPath, prefix: ["/tmp/fake-child.mjs"] };

const IMPLEMENTER_PROFILE: AgentProfile = {
	name: "implementer",
	description: "Implementation worker",
	prompt: "Implement the task.",
	hooks: "off",
};

const LEAN_PROFILE: AgentProfile = {
	name: "lean",
	description: "Lean worker",
	prompt: "Be concise.",
	lean: true,
	hooks: "off",
};

const READONLY_PROFILE: AgentProfile = {
	name: "researcher",
	description: "Read-only researcher",
	prompt: "Investigate.",
	readOnly: true,
	hooks: "off",
};

const BROWSER_PROFILE: AgentProfile = {
	name: "browser",
	description: "Browser worker",
	prompt: "Browse.",
	readOnly: true,
	headless: false,
	hooks: "off",
};

const tempDirs: string[] = [];

function makeTempDir(prefix = "octocode-f2-"): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function makeRun(overrides: Partial<ChildRun> = {}): ChildRun {
	return {
		args: [],
		cwd: "/tmp/repo",
		task: "implement feature",
		identity: { id: "imp-1", role: "implementer" },
		profile: IMPLEMENTER_PROFILE,
		onProgress: () => undefined,
		...overrides,
	};
}

function stubExecutor(kind: SubagentExecutor["kind"], available: boolean): SubagentExecutor {
	return {
		kind,
		available: () => available,
		async execute(): Promise<SubagentOutcome> {
			return { text: `handled-by-${kind}`, usage: emptyUsage() };
		},
	};
}

const pooled: PooledChild[] = [];
afterEach(async () => {
	for (const each of pooled.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("isPoolEligibleRun and SubagentRouter", () => {
	it("routes isolated implementer, lean, and read-only runs to rust-pool in auto mode", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		const isolation = { path: "/tmp/wt-1", repo: "/tmp/repo", cwd: "/tmp/wt-1" };
		expect(
			isPoolEligibleRun(
				makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "imp-iso", isolation } }),
				STANDARD_CLI,
			),
		).toBe(true);
		expect(
			router.select(makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "imp-iso", isolation } }), STANDARD_CLI)
				.kind,
		).toBe("rust-pool");
		expect(
			router.select(makeRun({ profile: LEAN_PROFILE, identity: { id: "lean-iso", isolation } }), STANDARD_CLI).kind,
		).toBe("rust-pool");
		expect(
			router.select(
				makeRun({ profile: READONLY_PROFILE, identity: { id: "ro-iso", isolation, mcpOnly: ["octocode"] } }),
				STANDARD_CLI,
			).kind,
		).toBe("rust-pool");
	});

	it("routes any profile, hooked and custom-MCP runs to rust-pool too: the child's real session serves them", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		const isolation = { path: "/tmp/wt-2", repo: "/tmp/repo", cwd: "/tmp/wt-2" };
		expect(router.select(makeRun({ profile: IMPLEMENTER_PROFILE }), STANDARD_CLI).kind).toBe("rust-pool");
		expect(
			router.select(
				makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "hook-iso", isolation, hooks: "decisions" } }),
				STANDARD_CLI,
			).kind,
		).toBe("rust-pool");
		expect(
			router.select(
				makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "mcp-iso", isolation, mcpNamed: ["custom"] } }),
				STANDARD_CLI,
			).kind,
		).toBe("rust-pool");
	});

	it("keeps browser, desktop and scripted CLI runs on process", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		const isolation = { path: "/tmp/wt-2", repo: "/tmp/repo", cwd: "/tmp/wt-2" };
		expect(
			router.select(makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "imp-script", isolation } }), SCRIPTED_CLI)
				.kind,
		).toBe("process");
		expect(
			router.select(makeRun({ profile: BROWSER_PROFILE, identity: { id: "br-iso", isolation } }), STANDARD_CLI).kind,
		).toBe("process");
		expect(
			router.select(
				makeRun({
					profile: { ...IMPLEMENTER_PROFILE, permissions: ["desktop.control"] },
					identity: { id: "desk-iso", isolation },
				}),
				STANDARD_CLI,
			).kind,
		).toBe("process");
	});
});

describe("RunCapabilityLease.allowedWriteRoots", () => {
	it("populates allowedWriteRoots for isolated runs and leaves it empty for non-isolated runs", () => {
		const wt = makeTempDir("wt-lease-");
		const scratch = makeTempDir("scratch-lease-");

		const isolatedLease = buildRunCapabilityLease({
			cwd: wt,
			identity: { id: "imp-1", scratch, isolation: { path: wt, repo: "/tmp/repo", cwd: wt } },
			profile: IMPLEMENTER_PROFILE,
		});
		expect(isolatedLease.allowedWriteRoots).toEqual([wt, scratch]);

		const isolatedNoScratch = buildRunCapabilityLease({
			cwd: wt,
			identity: { id: "imp-2", isolation: { path: wt, repo: "/tmp/repo", cwd: wt } },
			profile: IMPLEMENTER_PROFILE,
		});
		expect(isolatedNoScratch.allowedWriteRoots).toEqual([wt]);

		const sharedLease = buildRunCapabilityLease({
			cwd: wt,
			identity: { id: "imp-3", scratch },
			profile: IMPLEMENTER_PROFILE,
		});
		expect(sharedLease.allowedWriteRoots).toEqual([]);
	});
});

describe.runIf(hostRuns)("an isolated writer through the runtime", () => {
	it("writes inside its worktree and is refused a write into the main checkout, by path and through a symlink", async () => {
		const prepared = await prepareChild("implementer", "implementer", undefined, { isolated: true });
		const child = poolFor(prepared, childRunOf(prepared));
		pooled.push(child);
		const worktree = prepared.runIn.cwd;
		const mainRepo = prepared.fx.cwd;
		fs.symlinkSync(mainRepo, path.join(worktree, "main-link"));
		child.faux.setResponses(
			turns(
				callThenSay(
					[
						{ name: "file", input: writeInput(path.join(worktree, "inside.txt"), "ok-in-worktree\n") },
						{ name: "file", input: writeInput(path.join(mainRepo, "escaped.txt"), "bad\n") },
						{ name: "file", input: writeInput(path.join(worktree, "main-link", "linked.txt"), "bad\n") },
					],
					"finished",
				),
			),
		);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(fs.readFileSync(path.join(worktree, "inside.txt"), "utf8")).toBe("ok-in-worktree\n");
		expect(fs.existsSync(path.join(mainRepo, "escaped.txt"))).toBe(false);
		expect(fs.existsSync(path.join(mainRepo, "linked.txt"))).toBe(false);
		const results = sessionLines(child.sessionFile()!).flatMap((line) =>
			line.type === "message" && line.message.role === "toolResult" ? [line.message] : [],
		);
		expect(results.map((result) => result.isError === true)).toEqual([false, true, true]);
	}, 120_000);
});
