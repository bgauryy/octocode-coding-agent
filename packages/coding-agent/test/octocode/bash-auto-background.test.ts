import { withoutSourceHeader } from "../../src/octocode/shared/fence.ts";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { SessionManager } from "../../src/core/session-manager.ts";
import { registerBashTool } from "../../src/octocode/native/tools/bash/tool.ts";
import { BashJobs } from "../../src/octocode/files/bash-jobs.ts";
import {
	BACKGROUND_AFTER_ENV,
	backgroundAfterSeconds,
	foregroundPlan,
	timeLeft,
} from "../../src/octocode/files/bash/auto.ts";
import { isKnownLongCommand, sleepHint } from "../../src/octocode/files/bash/long-commands.ts";
import type { ShellSettings } from "../../src/octocode/files/bash-jobs/shell.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { createHarness, getMessageText } from "../suite/harness.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";
import { testFeatures } from "../helpers/features.ts";

const posix = process.platform !== "win32";

const until = async (check: () => boolean, ms = 10_000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

const setup = (shell: ShellSettings) => {
	const { api, tools, sent } = fakeHost();
	const jobs = new BashJobs(tmp());
	registerBashTool(api, new Subcommands(), jobs, () => shell);
	const ctx = fakeCtx({ cwd: tmp() });
	return { tool: tools.get("bash"), jobs, sent, ctx };
};

afterEach(() => {
	delete process.env[BACKGROUND_AFTER_ENV];
});

describe("the background threshold", () => {
	it("takes the environment first, then the setting, then 90 seconds; 0 turns it off", () => {
		expect(backgroundAfterSeconds(undefined, {})).toBe(90);
		expect(backgroundAfterSeconds(30, {})).toBe(30);
		expect(backgroundAfterSeconds(30, { [BACKGROUND_AFTER_ENV]: "5" })).toBe(5);
		expect(backgroundAfterSeconds(30, { [BACKGROUND_AFTER_ENV]: "0" })).toBe(0);
		expect(backgroundAfterSeconds(30, { [BACKGROUND_AFTER_ENV]: "soon" })).toBe(30);
		expect(backgroundAfterSeconds(-4, {})).toBe(90);
	});

	it("moves movable commands past the threshold and keeps short explicit timeouts as hard stops", () => {
		const plan = (params: Parameters<typeof foregroundPlan>[0], setting = 90) => foregroundPlan(params, setting, {});
		expect(plan({ command: "./slow-task" })).toMatchObject({ timeout: 90, auto: true, movable: true });
		// An explicit timeout past the threshold moves at the threshold while keeping the call's stop time.
		expect(plan({ command: "./slow-task", timeout: 180 })).toMatchObject({
			timeout: 90,
			auto: true,
			deliberate: false,
			capped: false,
			stopAfterSeconds: 180,
		});
		expect(plan({ command: "./slow-task", timeout: 300 })).toMatchObject({
			timeout: 90,
			auto: true,
			deliberate: false,
			capped: false,
			stopAfterSeconds: 300,
		});
		// A stream follower never exits by itself: it is stopped at a short timeout, and moves (keeping the stop time) at a long one.
		expect(plan({ command: "tail -f log", timeout: 5 })).toMatchObject({ timeout: 5, auto: false, deliberate: true });
		expect(plan({ command: "tail -f log", timeout: 3000 })).toMatchObject({
			timeout: 30,
			auto: true,
			deliberate: false,
			stopAfterSeconds: 3000,
		});
		expect(plan({ command: "./slow-task" }).stopAfterSeconds).toBeUndefined();
		expect(plan({ command: "./slow-task", timeout: 300, background: false })).toMatchObject({
			timeout: 90,
			auto: true,
			deliberate: false,
			stopAfterSeconds: 300,
		});
		// An explicit timeout at or below the threshold is a deliberate hard stop.
		expect(plan({ command: "./slow-task", timeout: 30 })).toMatchObject({
			timeout: 30,
			auto: false,
			deliberate: true,
			stopAfterSeconds: 30,
		});
		expect(plan({ command: "./slow-task", timeout: 90 })).toMatchObject({
			timeout: 90,
			auto: false,
			deliberate: true,
			stopAfterSeconds: 90,
		});
		expect(plan({ command: "./slow-task", background: false })).toMatchObject({ timeout: 90, auto: true });
		expect(plan({ command: "sleep 200" })).toMatchObject({ timeout: 900, auto: false, movable: false });
		expect(plan({ command: "./slow-task" }, 0)).toMatchObject({ timeout: 900, auto: false });
	});

	it.each([
		"yarn test",
		"yarn test:e2e",
		"npm test",
		"npm run test -- --watch=false",
		"yarn run check",
		"yarn run build:offline",
		"yarn vitest run --config vitest.octocode.config.ts",
		"npx vitest run",
		"jest --ci",
		"pytest -x",
		"python3 -m pytest tests",
		"node --test test/",
		"./test.sh",
		"cargo test",
		"cargo build --release",
		"go test ./...",
		"tsc -b",
		"yarn dev",
		"npm run serve",
		"npm start",
		"cd packages/x && FOO=1 yarn test",
	])("moves a known long command after 30 seconds, not 90: %s", (command) => {
		expect(foregroundPlan({ command }, 90, {})).toMatchObject({ timeout: 30, auto: true });
	});

	it.each(["./slow-task", "ls -la", "git status", "echo yarn test", "cat test.sh", "node script.js", "make"])(
		"keeps 90 seconds for an ordinary command: %s",
		(command) => {
			expect(foregroundPlan({ command }, 90, {})).toMatchObject({ timeout: 90, auto: true });
		},
	);

	it("recognises configured long-command patterns and ignores invalid ones", () => {
		const long = { patterns: ["bazel\\s+(?:test|build)", "make\\s+(?:test|check)", "(unclosed"] };
		for (const command of ["bazel test //...", "cd x && make check", "FOO=1 bazel build //app"]) {
			expect(isKnownLongCommand(command, long.patterns)).toBe(true);
			expect(foregroundPlan({ command }, 90, {}, long)).toMatchObject({ timeout: 30, auto: true });
			// Without the setting these run for the full threshold.
			expect(foregroundPlan({ command }, 90, {})).toMatchObject({ timeout: 90, auto: true });
		}
		expect(isKnownLongCommand("echo bazel test", long.patterns)).toBe(false);
		expect(isKnownLongCommand("make", long.patterns)).toBe(false);
	});

	it("takes the long-command and deliberate-wait thresholds from the settings", () => {
		expect(foregroundPlan({ command: "yarn test" }, 90, {}, { afterSeconds: 5 })).toMatchObject({
			timeout: 5,
			auto: true,
		});
		// When the background threshold is off, deliberateMaxSeconds caps explicit long timeouts.
		const own = { command: "./slow-task", timeout: 3000, background: false };
		expect(foregroundPlan(own, 0, {}, { deliberateMaxSeconds: 120 })).toMatchObject({ timeout: 120, capped: true });
		expect(foregroundPlan(own, 0, {})).toMatchObject({ timeout: 600, capped: true });
		// When the background threshold is shorter than deliberateMaxSeconds, the threshold moves it sooner.
		expect(foregroundPlan(own, 90, {})).toMatchObject({
			timeout: 90,
			auto: true,
			deliberate: false,
			capped: false,
			stopAfterSeconds: 3000,
		});
	});

	it("leaves a known long command alone when the threshold is off, shorter, or timeout is at or below the threshold", () => {
		expect(foregroundPlan({ command: "yarn test" }, 0, {})).toMatchObject({ timeout: 900, auto: false });
		expect(foregroundPlan({ command: "yarn test" }, 10, {})).toMatchObject({ timeout: 10, auto: true });
		expect(foregroundPlan({ command: "yarn test", timeout: 30, background: false }, 90, {})).toMatchObject({
			timeout: 30,
			auto: false,
			deliberate: true,
		});
		expect(foregroundPlan({ command: "yarn test", timeout: 180 }, 90, {})).toMatchObject({
			timeout: 30,
			auto: true,
			deliberate: false,
			stopAfterSeconds: 180,
		});
		expect(foregroundPlan({ command: "yarn test", timeout: 300, background: false }, 0, {})).toMatchObject({
			timeout: 300,
			auto: false,
			deliberate: true,
		});
	});
});

describe("a foreground wait with its own timeout", () => {
	const envs = { "a top-level session": {}, "a subagent": { [SUBAGENT_ENV]: "1" } };
	it.each(Object.entries(envs))(
		"in %s, waits at most 10 minutes when the background threshold is off; 10 minutes or less is unchanged",
		(_, env) => {
			const plan = (timeout: number) => foregroundPlan({ command: "./slow-task", timeout, background: false }, 0, env);
			expect(plan(3600)).toMatchObject({ timeout: 600, auto: true, deliberate: false, capped: true });
			expect(plan(3600).stopAfterSeconds).toBe(3600);
			expect(foregroundPlan({ command: "./slow-task", timeout: 3000 }, 0, env)).toMatchObject({
				timeout: 600,
				capped: true,
			});
			expect(plan(600)).toMatchObject({ timeout: 600, auto: false, deliberate: true, capped: false });
			expect(plan(300)).toMatchObject({ timeout: 300, auto: false, deliberate: true, capped: false });
			expect(foregroundPlan({ command: "sleep 3000", timeout: 3600, background: false }, 0, env).capped).toBe(false);
		},
	);

	it.runIf(posix).each(Object.entries(envs))(
		"in %s, the real tool moves a 3600 s wait to the background at 10 minutes when the threshold is off",
		async (_, env) => {
			for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
			const { tool, jobs, ctx } = setup({ backgroundAfterSeconds: 0 });
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const call = tool.execute(
					"t1",
					{ command: "echo f; sleep 30", background: false, timeout: 3600 },
					undefined,
					undefined,
					ctx,
				);
				const tick = () => new Promise((resolve) => setImmediate(resolve));
				for (let i = 0; vi.getTimerCount() === 0 && i < 2000; i++) await tick();
				await vi.advanceTimersByTimeAsync(599_000);
				expect(jobs.jobs.size).toBe(0);
				await vi.advanceTimersByTimeAsync(1_000);
				const result = await call;
				expect(result.content[0].text).toMatch(/Did not finish within (600s|10m); moved to the background as bash-1/);
				expect(result.content[0].text).toContain("a foreground wait lasts at most 10 minutes");
				expect(jobs.running()).toHaveLength(1);
				// The call's timeout still stops the command: the job keeps what is left of it.
				// (Only the timers are faked here, so the clock has not moved; `timeLeft` below covers the arithmetic.)
				expect(jobs.running()[0].timeout).toBe(3600);
				expect(result.content[0].text).toMatch(/the job is stopped after (3600s|60m|1h) more/);
			} finally {
				vi.useRealTimers();
				vi.unstubAllEnvs();
				await jobs.stopAll("session end");
			}
		},
	);
});

describe("what is left of a call's timeout when its command moves", () => {
	it("counts from the command's start, is at least one second, and is absent without a timeout", () => {
		expect(timeLeft(3600, 1_000_000, 1_000_000 + 600_000)).toBe(3000);
		expect(timeLeft(120, 1_000_000, 1_000_000 + 1_500)).toBe(119);
		expect(timeLeft(5, 1_000_000, 1_000_000 + 60_000)).toBe(1);
		expect(timeLeft(undefined, 1_000_000)).toBeUndefined();
	});
});

describe("the sleep hint", () => {
	it.each([
		"sleep 20",
		"sleep 45 && echo done",
		"sleep 1m",
		"while pgrep node; do sleep 5; done",
		"until [ -f x ]; do sleep 2; done",
	])("is given for %s", (command) => expect(sleepHint(command)).toContain("background: true"));
	it.each(["sleep 1", "sleep 19", "echo sleep 60", "yarn test"])("is not given for %s", (command) =>
		expect(sleepHint(command)).toBeUndefined(),
	);

	it("names the timer tool as well, only when the session declares it", () => {
		expect(sleepHint("sleep 60", true)).toContain("or set a `notify` request to be told when outside state holds");
		expect(sleepHint("sleep 60", true)).toContain("background: true");
		expect(sleepHint("sleep 60")).not.toContain("`notify`");
		expect(sleepHint("sleep 1", true)).toBeUndefined();
	});

	it.runIf(posix)("names the timer in the result of the real tool when timer is an active tool", async () => {
		const { api, tools } = fakeHost();
		api.tools.getActive = () => ["bash", "notify"];
		registerBashTool(api, new Subcommands(), new BashJobs(tmp()), () => ({ backgroundAfterSeconds: 0 }));
		const result = await tools
			.get("bash")
			.execute("t", { command: "false && sleep 25; echo ran" }, undefined, undefined, fakeCtx({ cwd: tmp() }));
		expect(JSON.stringify(result.content)).toContain("or set a `notify` request to be told");
	});

	it.runIf(posix)(
		"is appended to the result of a foreground command that still ran, only when it is a long wait",
		async () => {
			const { tool, ctx } = setup({ backgroundAfterSeconds: 0 });
			// The sleeps never run (`false &&`, a loop that does not start), so the test stays fast: the hint reads the text.
			for (const command of ["false && sleep 25; echo ran", "while false; do sleep 5; done; echo ran"]) {
				const text = JSON.stringify((await tool.execute("t", { command }, undefined, undefined, ctx)).content);
				expect(text, command).toContain("ran");
				expect(text, command).toContain("completion message");
			}
			const quick = JSON.stringify(
				(await tool.execute("t", { command: "sleep 1; echo ran" }, undefined, undefined, ctx)).content,
			);
			expect(quick).not.toContain("completion message");
		},
	);
});

describe.runIf(posix)("a foreground command past the threshold", () => {
	it("moves to the background, names the job and log, and reports its exit later like any background job", async () => {
		const { tool, jobs, sent, ctx } = setup({ backgroundAfterSeconds: 1 });
		const started = Date.now();
		const result = await tool.execute("t1", { command: "echo before; sleep 3; echo after" }, undefined, undefined, ctx);
		expect(Date.now() - started).toBeLessThan(2_900);
		const job = jobs.jobs.get("bash-1")!;
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toMatch(/^before\n\nDid not finish within 1s; moved to the background as bash-1/);
		expect(result.content[0].text).toContain("pass a timeout to wait in the foreground");
		expect(result.details).toMatchObject({ job: "bash-1", log: job.log, moved: true });
		expect(sent).toHaveLength(0);
		await until(() => sent.length === 1);
		expect(withoutSourceHeader(String(sent[0].message.content))).toMatch(
			/^\[exit 0 · [34]s · log: [^\n]*\]\nBackground bash bash-1 finished: [^\n]*\n[\s\S]*before\nafter$/,
		);
		expect(sent[0].message.details.id).toBe(result.details.job);
		expect(sent[0].options).toEqual({ triggerTurn: true, deliverAs: "steer", together: true });
		expect(jobs.jobs.size).toBe(0);
	});

	it("waits in the foreground when the call's timeout is at or below the threshold", async () => {
		const { tool, jobs, ctx } = setup({ backgroundAfterSeconds: 5 });
		const result = await tool.execute(
			"t1",
			{ command: "echo f; sleep 1; echo finished", background: false, timeout: 5 },
			undefined,
			undefined,
			ctx,
		);
		expect(result.content[0].text).toMatch(/^\[exit 0 · [\d.]+s\]\nf\nfinished\n$/);
		expect(jobs.jobs.size).toBe(0);
	});

	it("stops a deliberate wait at its own timeout instead of moving it to the background", async () => {
		const { tool, jobs, sent, ctx } = setup({ backgroundAfterSeconds: 1 });
		const message = await tool
			.execute("t1", { command: "echo f; sleep 30", background: false, timeout: 1 }, undefined, undefined, ctx)
			.catch((error: Error) => error.message);
		expect(message).toMatch(/^\[timed out after 1s\][\s\S]*f[\s\S]*a longer timeout, or with background: true/);
		expect(jobs.jobs.size).toBe(0);
		expect(sent).toHaveLength(0);
	});

	it("moves a command with an explicit timeout past the threshold and keeps the remaining stop time on the job", async () => {
		const { tool, jobs, sent, ctx } = setup({ backgroundAfterSeconds: 1 });
		try {
			const result = await tool.execute("t1", { command: "echo f; sleep 30", timeout: 10 }, undefined, undefined, ctx);
			expect(result.isError).toBeUndefined();
			expect(result.content[0].text).toMatch(/^f\n\nDid not finish within 1s; moved to the background as bash-1/);
			expect(result.content[0].text).toMatch(/the job is stopped after \d+s more/);
			expect(result.content[0].text).not.toContain("pass a timeout to wait in the foreground");
			expect(jobs.running()).toHaveLength(1);
			const left = jobs.running()[0].timeout!;
			expect(left).toBeGreaterThanOrEqual(7);
			expect(left).toBeLessThanOrEqual(10);
			expect(sent).toHaveLength(0);
		} finally {
			await jobs.stopAll("session end");
		}
	});

	it("keeps what is left of the timeout on a command a waiting message moved", async () => {
		const { tool, jobs, ctx } = setup({ backgroundAfterSeconds: 0 });
		ctx.hasPendingMessages = () => true;
		try {
			const result = await tool.execute("t1", { command: "echo f; sleep 30", timeout: 120 }, undefined, undefined, ctx);
			expect(result.content[0].text).toMatch(/moved to the background as bash-1/);
			const left = jobs.running()[0].timeout!;
			expect(left).toBeGreaterThan(110);
			expect(left).toBeLessThanOrEqual(120);
		} finally {
			await jobs.stopAll("session end");
		}
	});

	it("follows OCTOCODE_BASH_BACKGROUND_AFTER_SECONDS over the setting, in both directions", async () => {
		process.env[BACKGROUND_AFTER_ENV] = "1";
		const on = setup({ backgroundAfterSeconds: 0 });
		const moved = await on.tool.execute("t1", { command: "echo on; sleep 3" }, undefined, undefined, on.ctx);
		expect(moved.content[0].text).toMatch(/moved to the background as bash-1/);
		await on.jobs.stopAll("session end");
		process.env[BACKGROUND_AFTER_ENV] = "0";
		const off = setup({ backgroundAfterSeconds: 1 });
		const waited = await off.tool.execute(
			"t2",
			{ command: "echo off; sleep 2; echo waited" },
			undefined,
			undefined,
			off.ctx,
		);
		expect(waited.content[0].text).toMatch(/^\[exit 0 · [\d.]+s\]\noff\nwaited\n$/);
		expect(off.jobs.jobs.size).toBe(0);
	});

	it("leaves a sleep to its own deadline", async () => {
		const { tool, jobs, ctx } = setup({ backgroundAfterSeconds: 1 });
		const result = await tool.execute("t1", { command: "sleep 2" }, undefined, undefined, ctx);
		expect(result.content[0].text).toMatch(/^\[exit 0 · [\d.]+s · no output\]$/);
		expect(jobs.jobs.size).toBe(0);
	});
});

describe.runIf(posix)("a user message queued during a foreground command", () => {
	it("moves the command to the background at once, whatever the threshold", async () => {
		const { tool, jobs, sent, ctx } = setup({ backgroundAfterSeconds: 0 });
		let pending = false;
		ctx.hasPendingMessages = () => pending;
		setTimeout(() => {
			pending = true;
		}, 200);
		const started = Date.now();
		const result = await tool.execute("t1", { command: "echo going; sleep 3; echo gone" }, undefined, undefined, ctx);
		expect(Date.now() - started).toBeLessThan(2_900);
		expect(result.content[0].text).toMatch(
			/^going\n\nA message for you is waiting, so this command \(running \d+s?\) moved to the background as bash-1/,
		);
		expect(result.details).toMatchObject({ job: "bash-1", moved: true });
		await until(() => sent.length === 1);
		expect(sent[0].message.content).toMatch(/bash-1 finished[\s\S]*going\ngone$/);
		expect(jobs.jobs.size).toBe(0);
	});

	it("does not move a command that finishes quickly, even with a message waiting", async () => {
		const { tool, jobs, ctx } = setup({ backgroundAfterSeconds: 0 });
		ctx.hasPendingMessages = () => true;
		const result = await tool.execute("t1", { command: "echo quick" }, undefined, undefined, ctx);
		expect(result.content[0].text).toMatch(/^\[exit 0 · [\d.]+s\]\nquick\n$/);
		expect(jobs.jobs.size).toBe(0);
	});

	it("lets the turn go on to answer the message while the command keeps running", async () => {
		const root = tmp();
		const manager = SessionManager.create(root, path.join(root, "sessions"));
		const jobs = new BashJobs(tmp());
		const harness = await createHarness({
			sessionManager: manager,
			features: testFeatures([
				(api) => void registerBashTool(api, new Subcommands(), jobs, () => ({ backgroundAfterSeconds: 0 })),
			]),
		});
		await harness.session.bindFeatures({});
		let secondRequest: string[] = [];
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo working; sleep 30", reason: "long work" })], {
				stopReason: "toolUse",
			}),
			(context) => {
				secondRequest = context.messages.map((message) => getMessageText(message));
				return fauxAssistantMessage("the command runs in the background");
			},
		]);
		try {
			const turn = harness.session.prompt("build it");
			await until(() => harness.session.isStreaming);
			await new Promise((resolve) => setTimeout(resolve, 400));
			await harness.session.steer("status?");
			const started = Date.now();
			await turn;
			expect(Date.now() - started).toBeLessThan(10_000);
			expect(secondRequest.some((text) => text.includes("moved to the background as bash-1"))).toBe(true);
			expect(secondRequest.some((text) => text.includes("status?"))).toBe(true);
			expect(jobs.running()).toHaveLength(1);
			expect(fs.existsSync(jobs.jobs.get("bash-1")!.log)).toBe(true);
		} finally {
			await jobs.stopAll("session end");
			harness.cleanup();
		}
	});
});

describe.runIf(posix)("a message waiting while a foreground call runs", () => {
	const withMessageAfter = (ms: number | undefined) => {
		const made = setup({});
		const start = Date.now();
		const ctx = { ...made.ctx, hasPendingMessages: () => ms !== undefined && Date.now() - start >= ms };
		const run = async (params: Record<string, unknown>) => {
			try {
				return {
					text: (await made.tool.execute("t", params, undefined, undefined, ctx)).content[0].text,
				};
			} catch (error) {
				return { text: (error as Error).message };
			} finally {
				await made.jobs.stopAll("session end");
			}
		};
		return { ...made, run, elapsed: () => Date.now() - start };
	};

	it("ends a sleep at once and says the sleep did not complete", async () => {
		const { run, elapsed } = withMessageAfter(100);
		const { text } = await run({ command: "sleep 4", reason: "wait" });
		expect(elapsed()).toBeLessThan(1500);
		expect(text).toMatch(/message is waiting for you.*sleep did not complete/s);
	});

	it("lets a sleep run to its end when no message waits", async () => {
		const { run, elapsed } = withMessageAfter(undefined);
		const { text } = await run({ command: "sleep 1.2; echo finished", reason: "wait" });
		expect(elapsed()).toBeGreaterThanOrEqual(1200);
		expect(text).toContain("finished");
		expect(text).not.toContain("message is waiting");
	});

	it("moves other commands to the background, and stops one with its own timeout at the deadline", async () => {
		const moved = withMessageAfter(100);
		const first = await moved.run({ command: "echo a; sleep 6", reason: "work" });
		expect(first.text).toMatch(/moved to the background as bash-1/);
		const timed = withMessageAfter(undefined);
		const second = await timed.run({ command: "echo a; sleep 6", timeout: 1, reason: "work" });
		expect(timed.elapsed()).toBeLessThan(4000);
		expect(second.text).toMatch(/timed out after 1s/i);
		expect(second.text).not.toContain("message is waiting");
	});
});

describe.runIf(posix)("handoff and exit race regressions", () => {
	it("resolves done and cleans up when adopting a child that already exited", async () => {
		const jobs = new BashJobs(tmp());
		const child = spawn("sh", ["-c", "echo done; exit 0"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
		// Drain pipes and wait until the child has already exited before calling adopt.
		child.stdout?.resume();
		child.stderr?.resume();
		await new Promise<void>((resolve) => child.once("exit", () => resolve()));
		expect(child.exitCode).toBe(0);

		let reported: { code: number | null; signal: NodeJS.Signals | null } | undefined;
		const startedAt = Date.now();
		const job = jobs.adopt(
			child,
			"echo done; exit 0",
			tmp(),
			(_job, exit) => {
				reported = { code: exit.code, signal: exit.signal };
			},
			{ output: Buffer.from("done\n"), startedAt },
		);

		const exit = await job.done;
		expect(exit.code).toBe(0);
		expect(exit.signal).toBeNull();
		await until(() => reported !== undefined && jobs.jobs.size === 0);
		expect(reported).toEqual({ code: 0, signal: null });
	});

	it("finishes promptly without waiting for the 1s drain fallback when adopting a child whose pipes already closed", async () => {
		const jobs = new BashJobs(tmp());
		// Close stdout and stderr immediately while keeping the shell alive briefly.
		const child = spawn("sh", ["-c", "exec 1>&- 2>&-; sleep 0.2"], {
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout?.resume();
		child.stderr?.resume();
		await Promise.all([
			new Promise<void>((resolve) => child.stdout.once("close", () => resolve())),
			new Promise<void>((resolve) => child.stderr.once("close", () => resolve())),
		]);
		expect(child.exitCode).toBeNull();

		let settled = false;
		const job = jobs.adopt(
			child,
			"exec 1>&- 2>&-; sleep 0.2",
			tmp(),
			() => {
				settled = true;
			},
			{
				output: Buffer.alloc(0),
				startedAt: Date.now(),
			},
		);

		let fallbackFired = false;
		const fallbackTimer = setTimeout(() => {
			fallbackFired = true;
		}, 700);
		try {
			const exit = await job.done;
			expect(exit.code).toBe(0);
			expect(fallbackFired).toBe(false);
			await until(() => settled);
		} finally {
			clearTimeout(fallbackTimer);
		}
	});
});
