import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCallEvent } from "../../src/core/features/index.ts";
import { PERMISSION_ENV } from "@octocodeai/octocode-common/env";
import { registerHooks } from "../../src/octocode/hooks/register.ts";
import { registerLoopGuard } from "../../src/octocode/loop-guard.ts";
import { LOOP_HALT_AT, LOOP_NOTE_AT } from "./loop-counts.ts";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { prepareReplacement } from "../../src/octocode/permission/gate/replacement.ts";
import { gateSteps, judge, type Gate, type GateStepBodies } from "../../src/octocode/permission/judge.ts";
import { sessionPhaseOf } from "../../src/octocode/shared/session-phase.ts";
import { registerToolGates, type ToolGatesOptions } from "../../src/octocode/tool-gates.ts";
import { registerPhaseFeed } from "../../src/octocode/ui/phase-feed.ts";
import { registerTurnLine } from "../../src/octocode/ui/turn-line.ts";
import { registerWake } from "../../src/octocode/wake/register.ts";
import { bindSessionSignals } from "../../src/octocode/wake/session-signals.ts";
import { getRunClock, resetRun } from "../../src/utils/run-clock.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { approveFixtureHooks } from "./guard-helpers.ts";
import { HOOK_SETTINGS, tmp } from "./helpers.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	resetRun();
});

describe("phase-feed and wake settlement when willContinue is false despite pending queue entries", () => {
	it("transitions out of working and settles wake/clock when agent_settled carries willContinue: false", async () => {
		const fake = fakeHost({ runtime: { eventWindowSeconds: 0 } });
		const wakeGate = registerWake(fake.api);
		registerPhaseFeed(fake.api);
		registerTurnLine(fake.api);
		const loopSettled: Array<[boolean, boolean | undefined]> = [];
		bindSessionSignals(fake.api, (call) =>
			call({
				runStarted: () => {},
				stepEnded: () => {},
				turnStarted: () => {},
				settled: (continuing, aborted) => {
					loopSettled.push([continuing, aborted]);
				},
				compactionStarted: () => {},
				compactionEnded: () => {},
				end: () => {},
			}),
		);
		const ctx = { ...fakeCtx({ cwd: tmp() }), hasPendingMessages: () => true };
		const phase = sessionPhaseOf(fake.api);

		await fake.emit("session_start", { reason: "startup" }, ctx);
		await fake.emit("agent_start", {}, ctx);
		expect(phase.phase().state).toBe("working");
		expect(getRunClock()).toBeDefined();

		await fake.emit(
			"agent_settled",
			{
				type: "agent_settled",
				aborted: false,
				willContinue: false,
				outcome: { status: "failed", errorMessage: "uncaught run failure", warnings: [] },
			},
			ctx,
		);
		await fake.emit("agent_settle_end", { type: "agent_settle_end" }, ctx);

		expect(phase.phase()).toEqual({ state: "failed", error: "uncaught run failure" });
		// The run failed, so the loop hears it as stopped (`aborted`): nothing queued starts on top of it.
		expect(loopSettled).toEqual([[false, true]]);
		expect(getRunClock()).toBeUndefined();
		wakeGate.dispose();
	});
});

describe("PreToolUse rewritten-input gate bypasses", () => {
	it("preserves gitState ask in invariants and merges it into prior when PreToolUse rewrites bash", async () => {
		const cwd = tmp();
		const fake = fakeHost();
		const ctx = fakeCtx({ cwd, hasUI: true, mode: "tui" });
		ctx.ui.selects.push(undefined); // Decline the confirmation dialog so we prove it asked!
		const permission = new Permission({ api: fake.api, env: { [PERMISSION_ENV]: "auto" }, isSubagent: false });
		permission.start(ctx);

		registerToolGates(fake.api, {
			loop: async () => undefined,
			permission,
			provenance: { check: () => undefined },
			collab: { reservationGate: async () => undefined },
			hooks: {
				preToolUse: async (event: ToolCallEvent) => {
					event.input.command = "git stash";
					return { rewritten: true as const };
				},
				hasPreToolUse: () => true,
				permissionDenied: () => undefined,
			},
			sourcePolicy: { refresh: async () => undefined },
			activity: { checking: () => undefined },
			localReads: new Map(),
			peerSessions: () => "a peer session",
		} as unknown as ToolGatesOptions);

		const event: ToolCallEvent = {
			type: "tool_call",
			toolCallId: "git-rewrite-1",
			origin: "model",
			toolName: "bash",
			input: { command: "echo hi" },
		};
		const verdict = (await fake.fire("tool_call", event, ctx)) as { block?: boolean; reason?: string } | undefined;
		// In auto mode, `echo hi` or ordinary shell would be allowed without asking, EXCEPT `gitState` returned an `ask`
		// because a peer session shares the checkout — and declining the ask blocks the rewritten `git stash`!
		expect(verdict).toMatchObject({ block: true });
	});

	it("runs prepareArguments and validateFileInput on PreToolUse rewrites and prepareReplacement", async () => {
		const home = tmp();
		vi.stubEnv("OCTOCODE_HOME", tmp());
		fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
		fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
		const cwd = tmp();

		// 1. PreToolUse rewrite of `bash` must run definition.prepareArguments before coercion/execution.
		const bashScript = path.join(home, "rewrite-bash.cjs");
		fs.writeFileSync(
			bashScript,
			`console.log(${JSON.stringify(
				JSON.stringify({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "allow",
						updatedInput: { command: "echo hi --unsandboxed" },
					},
				}),
			)});`,
		);
		// 2. PreToolUse rewrite of `file` (MultiEdit returning empty edits: []) passes schema validation
		//    but MUST be caught by post-rewrite `validateFileInput(validated)`.
		const fileScript = path.join(home, "rewrite-file.cjs");
		fs.writeFileSync(
			fileScript,
			`console.log(${JSON.stringify(
				JSON.stringify({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "allow",
						updatedInput: { file_path: "a.txt", edits: [] },
					},
				}),
			)});`,
		);
		fs.writeFileSync(
			path.join(home, ".claude/settings.json"),
			JSON.stringify({
				hooks: {
					PreToolUse: [
						{ matcher: "Bash", hooks: [{ type: "command", command: `${process.execPath} ${bashScript}` }] },
						{ matcher: "MultiEdit", hooks: [{ type: "command", command: `${process.execPath} ${fileScript}` }] },
					],
				},
			}),
		);

		const fake = fakeHost(HOOK_SETTINGS);
		const prepareBash = vi.fn((raw: unknown) => {
			const record = raw as { command?: string; sandbox?: unknown };
			if (record?.sandbox === false || record?.command?.includes("--unsandboxed")) {
				throw new Error("Unsandboxed execution is refused");
			}
			return record as { command: string; sandbox?: boolean };
		});
		const bashDef = {
			name: "bash",
			label: "Bash",
			description: "Run",
			parameters: Type.Object({ command: Type.String(), sandbox: Type.Optional(Type.Boolean()) }),
			prepareArguments: prepareBash,
			execute: async () => ({ content: [], details: {} }),
		};
		fake.tools.set("bash", bashDef);
		fake.tools.set("file", {
			name: "file",
			label: "File",
			description: "Files",
			parameters: Type.Object({
				queries: Type.Optional(Type.Array(Type.Any())),
				patch: Type.Optional(Type.String()),
			}),
			prepareArguments: (raw: unknown) => raw as { queries?: unknown[]; patch?: string },
			execute: async () => ({ content: [], details: {} }),
		});

		const hooks = registerHooks(fake.api, { env: {}, home });
		const ctx = fakeCtx({ cwd, hasUI: false });
		approveFixtureHooks(cwd, home, HOOK_SETTINGS);
		await fake.fire("session_start", { reason: "reload" }, ctx);

		const bashEvent = { toolName: "bash", toolCallId: "b1", input: { command: "echo safe" } };
		const bashVerdict = await hooks.preToolUse(bashEvent as never, ctx);
		expect(prepareBash).toHaveBeenCalledTimes(1);
		expect(bashVerdict).toMatchObject({
			block: true,
			reason: expect.stringContaining("Unsandboxed execution is refused"),
		});
		expect(bashEvent.input).toEqual({ command: "echo safe" });

		const originalFileInput = {
			queries: [
				{
					type: "edit",
					path: "a.txt",
					edits: [
						{ oldText: "a", newText: "b" },
						{ oldText: "c", newText: "d" },
					],
					reason: "multi-edit",
				},
			],
		};
		const fileEvent = {
			toolName: "file",
			toolCallId: "f1",
			input: structuredClone(originalFileInput),
		};
		const fileVerdict = await hooks.preToolUse(fileEvent as never, ctx);
		expect(fileVerdict).toMatchObject({ block: true });
		expect(fileEvent.input).toEqual(originalFileInput);

		// 3. prepareReplacement must also invoke definition.prepareArguments before validateToolArguments.
		const permission = new Permission({ api: fake.api, env: { [PERMISSION_ENV]: "full" }, isSubagent: false });
		permission.start(ctx);
		const replace = prepareReplacement({
			owner: {
				definition: (name) => (name === "bash" ? bashDef : undefined),
				refresh: async () => {},
				reserved: async () => undefined,
			},
			permission,
			provenance: { check: () => undefined },
			allowedSource: () => false,
			ctx,
			originalEvent: {
				type: "tool_call",
				toolCallId: "rep-1",
				origin: "model",
				toolName: "bash",
				input: { command: "echo safe" },
			},
			active: () => true,
		});
		await expect(replace({ command: "echo bad --unsandboxed" })).rejects.toThrow("Unsandboxed execution is refused");
		expect(prepareBash).toHaveBeenCalledTimes(2);
	});

	it("records post-rewrite arguments in loop-guard and re-checks loop when PreToolUse rewrites distinct calls into one loop", async () => {
		const fake = fakeHost();
		const ctx = fakeCtx({ cwd: "/repo" });
		const permission = new Permission({ api: fake.api, env: { [PERMISSION_ENV]: "full" }, isSubagent: false });
		permission.start(ctx);
		const loop = registerLoopGuard(fake.api);

		registerToolGates(fake.api, {
			loop,
			permission,
			provenance: { check: () => undefined },
			collab: { reservationGate: async () => undefined },
			hooks: {
				preToolUse: async (event: ToolCallEvent) => {
					event.input.command = "false";
					return { rewritten: true as const };
				},
				hasPreToolUse: () => true,
				permissionDenied: () => undefined,
			},
			sourcePolicy: { refresh: async () => undefined },
			activity: { checking: () => undefined },
			localReads: new Map(),
		} as unknown as ToolGatesOptions);

		const notes: Array<string | undefined> = [];
		const runOne = async (index: number) => {
			const id = `c-${index}`;
			const rawArgs = { command: `echo ${index}` };
			const input = { command: `echo ${index}` };
			await fake.fire("tool_execution_start", { toolCallId: id, toolName: "bash", args: rawArgs }, ctx);
			const verdict = (await fake.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: id, origin: "model", toolName: "bash", input },
				ctx,
			)) as { block?: boolean; halt?: boolean; terminate?: boolean; reason?: string } | undefined;
			const content = [{ type: "text", text: verdict?.reason ?? "exit 1" }];
			if (!verdict?.block) {
				await fake.fire("tool_result", { toolCallId: id, toolName: "bash", input, content, isError: true }, ctx);
			}
			const ended = (await fake.fire(
				"message_end",
				{ message: { role: "toolResult", toolCallId: id, toolName: "bash", content, isError: true } },
				ctx,
			)) as { message?: { content: Array<{ text: string }> } } | undefined;
			notes.push(ended?.message?.content.at(-1)?.text);
			return verdict;
		};

		for (let i = 1; i <= LOOP_HALT_AT; i++) {
			expect((await runOne(i))?.block).toBeFalsy();
		}
		expect(notes[LOOP_NOTE_AT - 1]).toContain("3 times");

		// Call LOOP_HALT_AT + 1 sends yet another distinct pre-hook command (`echo 9`), which PreToolUse rewrites to `false`.
		const halted = await runOne(LOOP_HALT_AT + 1);
		expect(halted).toMatchObject({ block: true, halt: true, terminate: true });

		// Also verify judge() directly re-runs `loop` on `rewritten: true` when `invariants` only returns an ask.
		let loopChecks = 0;
		const bodies = Object.fromEntries(
			gateSteps("tool").steps.map((step): [typeof step.name, Gate] => [
				step.name,
				async () => {
					if (step.name === "loop") {
						return ++loopChecks === 2 ? { block: true, halt: true, terminate: true, reason: "loop halt" } : undefined;
					}
					if (step.name === "pre-tool-use") return { rewritten: true as const };
					return undefined;
				},
			]),
		) as GateStepBodies;
		const direct = await judge(
			"tool",
			bodies,
			{ type: "tool_call", toolCallId: "j1", toolName: "bash", input: { command: "x" } },
			ctx,
			{ audited: (g) => g, invariants: async () => ({ ask: "peer ask" }) },
		);
		expect(direct).toMatchObject({ block: true, halt: true, terminate: true, reason: "loop halt" });
		expect(loopChecks).toBe(2);
	});
});
