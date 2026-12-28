import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_ROLE_ENV } from "../../../src/octocode/team/store/env.ts";
import { currentToolRoles } from "../../../../mcp/src/api.ts";
import { HEADLESS_PORTS } from "../../../src/main/run-host-ports.ts";
import { hasUserAuthority } from "../../../src/core/input-origin.ts";
import { PERMISSION_ENV, READ_ONLY_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { currentSessionId, currentSessionWorkspace } from "../../../src/storage/runtime-paths.ts";
import { createEnvScope, currentRunEnv } from "../../../src/octocode/shared/scoped-env.ts";
import { outsideRunEnv } from "../../../src/octocode/subagents/run-host/outside-run.ts";
import { createChildHost } from "../../../src/octocode/subagents/run-host/child.ts";
import { RunHostUnsupported } from "../../../src/octocode/subagents/run-host/unsupported.ts";
import { currentOptInSandboxSession, setOptInSandboxSession } from "../../../src/octocode/permission/sandbox/opt-in.ts";
import { nativeFeatureSet } from "../../helpers/native-features.ts";
import {
	activeCommandSandbox,
	createCommandSandboxScope,
	setCommandSandbox,
} from "../../../src/utils/command-sandbox.ts";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { outputDir } from "../../../src/octocode/shared/home.ts";
import { childHost, idleBinding } from "./harness.ts";

const open: Array<{ prepared: PreparedChild; host?: { dispose(): Promise<void> } }> = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.host?.dispose();
		each.prepared.cleanup();
	}
});

describe("two child sessions in one process", () => {
	it("a read-only role and a writer do not see each other's role, in either order or at once", async () => {
		const reader = await prepareChild("reviewer", "reviewer");
		const writer = await prepareChild("implementer", "implementer", undefined, { id: "child-writer" });
		const [readerChild, writerChild] = await Promise.all([childHost(reader), childHost(writer)]);
		open.push({ prepared: reader, host: readerChild.host }, { prepared: writer, host: writerChild.host });

		// Each child's own environment says what it is; nothing of either reached the process.
		expect(readerChild.host.env[READ_ONLY_ENV]).toBe("1");
		expect(writerChild.host.env[READ_ONLY_ENV]).toBeUndefined();
		expect(readerChild.host.env[AGENT_ROLE_ENV]).toBe("reviewer");
		expect(writerChild.host.env[AGENT_ROLE_ENV]).toBe("implementer");
		expect(process.env[READ_ONLY_ENV]).toBeUndefined();
		expect(process.env[SUBAGENT_ENV]).toBeUndefined();
		expect(process.env[AGENT_ROLE_ENV]).toBeUndefined();
	}, 90_000);

	it("the parent's foreground session stays the parent's while children start", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		const child = await childHost(prepared);
		open.push({ prepared, host: child.host });
		expect(currentSessionId()).toBe("parent-session-example");
		expect(currentSessionWorkspace()).toBe(prepared.fx.cwd);
	}, 60_000);

	it("a run with no parent session to relay its dialogs to is refused, not run without them", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		try {
			await expect(
				createChildHost(
					{
						task: prepared.task,
						args: prepared.args,
						cwd: prepared.runIn.cwd,
						identity: { ...prepared.identity, relay: true },
						onProgress: () => undefined,
					},
					{ env: {}, nativeFeatures: nativeFeatureSet(), headless: HEADLESS_PORTS },
					idleBinding(),
				),
			).rejects.toBeInstanceOf(RunHostUnsupported);
		} finally {
			prepared.cleanup();
		}
	});
});

describe("process-wide state a child session keeps per run", () => {
	it("the child's MCP roles and input origin are the child's: the parent's own are untouched", async () => {
		expect(hasUserAuthority()).toBe(true);
		// Preparing the child publishes the parent's own roles, as the parent's MCP servers do when they load.
		const prepared = await prepareChild("implementer", "implementer");
		const before = currentToolRoles();
		expect(before.readers.size).toBeGreaterThan(0);
		const child = await childHost(prepared);
		try {
			// The child's session published its servers' roles inside its scope only.
			expect(child.host.inRun(() => currentToolRoles().readers.size)).toBeGreaterThan(0);
			expect(currentToolRoles()).toBe(before);
			// A process child serves an RPC client: what it does is never the terminal user's own input.
			expect(child.host.inRun(() => hasUserAuthority())).toBe(false);
			expect(hasUserAuthority()).toBe(true);
		} finally {
			await child.host.dispose();
			prepared.cleanup();
		}
	}, 60_000);

	it("the parent's opt-in sandbox policy source and prompts survive a child's session start", async () => {
		const parentMode = () => "manual" as const;
		const parentPrompts = { ask: async () => true } as never;
		setOptInSandboxSession(parentMode, parentPrompts);
		const prepared = await prepareChild("implementer", "implementer");
		setOptInSandboxSession(parentMode, parentPrompts);
		const child = await childHost(prepared);
		try {
			const own = child.host.inRun(() => currentOptInSandboxSession());
			expect(own).toBeDefined();
			expect(own?.mode).not.toBe(parentMode);
			const kept = currentOptInSandboxSession();
			expect(kept?.mode).toBe(parentMode);
			expect(kept?.prompts).toBe(parentPrompts);
		} finally {
			await child.host.dispose();
			prepared.cleanup();
		}
	}, 60_000);

	it("two children with different sandbox settings each get their own command sandbox, and the parent's is unchanged", async () => {
		const sandboxed = await prepareChild("implementer", "implementer");
		const plain = await prepareChild("implementer", "implementer", undefined, { id: "child-plain" });
		const parentSandbox = { allowsUnsandboxed: false, wrap: async () => undefined };
		setCommandSandbox(parentSandbox);
		try {
			fs.writeFileSync(path.join(sandboxed.fx.agentDir, "settings.json"), JSON.stringify({ sandbox: { mode: "on" } }));
			// Both start while the other lives: the process holds one sandbox, each run holds its own.
			const [on, off] = await Promise.all([childHost(sandboxed), childHost(plain)]);
			try {
				const own = on.host.inRun(() => activeCommandSandbox());
				expect(own).toBeDefined();
				expect(own).not.toBe(parentSandbox);
				// The child that set sandbox.mode off runs unsandboxed even though the process is sandboxed.
				expect(off.host.inRun(() => activeCommandSandbox())).toBeUndefined();
				// The parent's own did not move, inside or outside any scope's reach.
				expect(activeCommandSandbox()).toBe(parentSandbox);
				// A later change by one run reaches no other.
				on.host.inRun(() => setCommandSandbox(undefined));
				expect(on.host.inRun(() => activeCommandSandbox())).toBeUndefined();
				expect(activeCommandSandbox()).toBe(parentSandbox);
			} finally {
				await on.host.dispose();
				await off.host.dispose();
			}
		} finally {
			setCommandSandbox(undefined);
			sandboxed.cleanup();
			plain.cleanup();
		}
	}, 90_000);

	it("a scope that has not chosen a command sandbox follows the process's, never none", () => {
		const parentSandbox = { allowsUnsandboxed: true, wrap: async () => undefined };
		setCommandSandbox(parentSandbox);
		try {
			const scope = createCommandSandboxScope();
			expect(scope.run(() => activeCommandSandbox())).toBe(parentSandbox);
			scope.run(() => setCommandSandbox(undefined));
			expect(scope.run(() => activeCommandSandbox())).toBeUndefined();
			expect(activeCommandSandbox()).toBe(parentSandbox);
		} finally {
			setCommandSandbox(undefined);
		}
	});
});

describe("the environment of a run", () => {
	it("is private: reads, writes, deletions and key listings of one run never reach another or the process", async () => {
		const a = createEnvScope({ SHARED: "base", ONLY_A: "a" });
		const b = createEnvScope({ SHARED: "base" });
		const seen = await Promise.all([
			a.run(async () => {
				process.env.SHARED = "from-a";
				delete process.env.ONLY_A;
				await new Promise((resolve) => setTimeout(resolve, 20));
				return {
					shared: process.env.SHARED,
					only: process.env.ONLY_A,
					keys: Object.keys(process.env),
					inScope: currentRunEnv() === a.env,
				};
			}),
			b.run(async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				process.env.ONLY_B = "b";
				return {
					shared: process.env.SHARED,
					only: process.env.ONLY_A,
					keys: Object.keys(process.env),
					inScope: currentRunEnv() === b.env,
				};
			}),
		]);
		expect(seen[0]).toMatchObject({ shared: "from-a", only: undefined, inScope: true });
		expect(seen[0].keys.sort()).toEqual(["SHARED"]);
		expect(seen[1]).toMatchObject({ shared: "base", only: undefined, inScope: true });
		expect(seen[1].keys.sort()).toEqual(["ONLY_B", "SHARED"]);
		expect(process.env.SHARED).toBeUndefined();
		expect(process.env.ONLY_B).toBeUndefined();
		expect(currentRunEnv()).toBeUndefined();
	});

	it("is the same inside timers and promise continuations a run starts, and gone for the parent's code a run calls", async () => {
		const scope = createEnvScope({ [PERMISSION_ENV]: "manual" });
		const inner = await scope.run(
			() =>
				new Promise<string | undefined>((resolve) => {
					setTimeout(() => queueMicrotask(() => resolve(process.env[PERMISSION_ENV])), 5);
				}),
		);
		expect(inner).toBe("manual");
		const parentView = await scope.run(() => outsideRunEnv(() => process.env[PERMISSION_ENV]));
		expect(parentView).toBe(process.env[PERMISSION_ENV]);
	});
});

describe("a child session's resources", () => {
	it("dispose ends the session and removes the child's secret and handoff files", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		const child = await childHost(prepared);
		const snapshot = child.host.env.OCTOCODE_SKILL_SNAPSHOT_FILE;
		expect(snapshot && fs.existsSync(snapshot)).toBeTruthy();
		const credentials = outputDir("child-credentials");
		await child.host.dispose();
		await child.host.dispose();
		expect(fs.existsSync(snapshot!)).toBe(false);
		// The child took its secret at start and removed its file; none is left behind either way.
		expect(fs.readdirSync(credentials).filter((name) => name.startsWith("nonce-"))).toEqual([]);
		prepared.cleanup();
	}, 60_000);
});
