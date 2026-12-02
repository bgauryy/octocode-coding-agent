import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_ROLE_ENV } from "../../../src/octocode/team/store/env.ts";
import { currentToolRoles } from "../../../../mcp/src/api.ts";
import { HEADLESS_PORTS } from "../../../src/main/run-host-ports.ts";
import { hasUserAuthority } from "../../../src/core/input-origin.ts";
import { PERMISSION_ENV, READ_ONLY_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { currentSessionId, currentSessionWorkspace } from "../../../src/storage/runtime-paths.ts";
import { createEnvScope, currentRunEnv, outsideRunEnv } from "../../../src/octocode/subagents/run-host/scoped-env.ts";
import { RunHostUnsupported, createRunHost } from "../../../src/octocode/subagents/run-host/index.ts";
import { currentOptInSandboxSession, setOptInSandboxSession } from "../../../src/octocode/permission/sandbox/opt-in.ts";
import { nativeFeatureSet } from "../../helpers/native-features.ts";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { channel, textOf, toolResult } from "./calls.ts";
import { outputDir } from "../../../src/octocode/shared/home.ts";
import { hostChild } from "./harness.ts";

const open: Array<{ prepared: PreparedChild; pipe: ReturnType<typeof channel> }> = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pipe.hosts.dispose();
		each.prepared.cleanup();
	}
});

const write = (file: string) => ({
	reason: "write",
	queries: [{ reason: "write", type: "write", path: file, content: "x\n" }],
});

describe("two run hosts in one process", () => {
	it("a read-only role and a writer do not see each other's role, in either order or at once", async () => {
		const reader = await prepareChild("reviewer", "reviewer");
		const writer = await prepareChild("implementer", "implementer");
		const readerChild = await hostChild(reader, { runId: "run-reader" });
		const writerChild = await hostChild(writer, { runId: "run-writer" });
		const pipe = channel();
		pipe.add(readerChild.host);
		pipe.add(writerChild.host);
		open.push({ prepared: reader, pipe }, { prepared: writer, pipe: channel() });

		const readerFile = path.join(reader.runIn.cwd, "from-reader.txt");
		const writerFile = path.join(writer.runIn.cwd, "from-writer.txt");
		const [fromReader, fromWriter] = await Promise.all([
			pipe.call(readerChild.host.runId, "tool.execute", { toolCallId: "r1", name: "file", input: write(readerFile) }),
			pipe.call(writerChild.host.runId, "tool.execute", { toolCallId: "w1", name: "file", input: write(writerFile) }),
		]);
		expect(toolResult(fromReader).isError).toBe(true);
		expect(fs.existsSync(readerFile)).toBe(false);
		expect(toolResult(fromWriter).isError).toBe(false);
		expect(fs.readFileSync(writerFile, "utf8")).toBe("x\n");

		// Each child's own environment says what it is; nothing of either reached the process.
		expect(readerChild.host.env[READ_ONLY_ENV]).toBe("1");
		expect(writerChild.host.env[READ_ONLY_ENV]).toBeUndefined();
		expect(readerChild.host.env[AGENT_ROLE_ENV]).toBe("reviewer");
		expect(writerChild.host.env[AGENT_ROLE_ENV]).toBe("implementer");
		expect(process.env[READ_ONLY_ENV]).toBeUndefined();
		expect(process.env[SUBAGENT_ENV]).toBeUndefined();
		expect(process.env[AGENT_ROLE_ENV]).toBeUndefined();
		await writerChild.host.dispose();
	}, 90_000);

	it("the parent's foreground session stays the parent's while children start and run", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		const child = await hostChild(prepared);
		const pipe = channel();
		pipe.add(child.host);
		open.push({ prepared, pipe });
		expect(currentSessionId()).toBe("parent-session-example");
		expect(currentSessionWorkspace()).toBe(prepared.fx.cwd);
		toolResult(
			await pipe.call(child.host.runId, "tool.execute", {
				toolCallId: "s1",
				name: "file",
				input: write(path.join(prepared.runIn.cwd, "s.txt")),
			}),
		);
		expect(currentSessionId()).toBe("parent-session-example");
	}, 60_000);

	it("a run with no parent session to relay its dialogs to is refused, not run without them", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		try {
			await expect(
				createRunHost(
					{
						task: prepared.task,
						args: prepared.args,
						cwd: prepared.runIn.cwd,
						identity: { ...prepared.identity, relay: true },
						onProgress: () => undefined,
					},
					{ env: {}, nativeFeatures: nativeFeatureSet(), headless: HEADLESS_PORTS },
				),
			).rejects.toBeInstanceOf(RunHostUnsupported);
		} finally {
			prepared.cleanup();
		}
	});
});

describe("process-wide state a run host keeps per run", () => {
	it("the child's MCP roles and input origin are the child's: the parent's own are untouched", async () => {
		expect(hasUserAuthority()).toBe(true);
		// Preparing the child publishes the parent's own roles, as the parent's MCP servers do when they load.
		const prepared = await prepareChild("implementer", "implementer");
		const before = currentToolRoles();
		expect(before.readers.size).toBeGreaterThan(0);
		const child = await hostChild(prepared);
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
		const child = await hostChild(prepared);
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

	it("a child whose settings turn the command sandbox on is refused: that sandbox is one per process", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		try {
			fs.writeFileSync(path.join(prepared.fx.agentDir, "settings.json"), JSON.stringify({ sandbox: { mode: "on" } }));
			await expect(hostChild(prepared)).rejects.toBeInstanceOf(RunHostUnsupported);
		} finally {
			prepared.cleanup();
		}
	}, 60_000);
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

describe("a run host's resources", () => {
	it("dispose ends the session and removes the child's secret and handoff files", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		const child = await hostChild(prepared);
		const snapshot = child.host.env.OCTOCODE_SKILL_SNAPSHOT_FILE;
		expect(snapshot && fs.existsSync(snapshot)).toBeTruthy();
		// Its session file is the one a process child writes: in the child's session folder, named by its session id.
		expect(child.host.sessionFile).toBe(
			path.join(prepared.fx.scratch, "session", path.basename(child.host.sessionFile!)),
		);
		expect(child.host.sessionFile).toMatch(/_child-example\.jsonl$/);
		const credentials = outputDir("child-credentials");
		await child.host.dispose();
		await child.host.dispose();
		expect(fs.existsSync(snapshot!)).toBe(false);
		// The child took its secret at start and removed its file; none is left behind either way.
		expect(fs.readdirSync(credentials).filter((name) => name.startsWith("nonce-"))).toEqual([]);
		prepared.cleanup();
		void textOf;
	}, 60_000);
});
