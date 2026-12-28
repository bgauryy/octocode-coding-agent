import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedTrust } from "./e2e-helpers/seed-trust.ts";
import {
	type Endpoint,
	killEverything,
	sandbox,
	script,
	type Step,
	startEndpoint,
} from "./e2e-real-process-harness.ts";
import {
	alive,
	disposeTerminals,
	expectNoSurvivors,
	pendingWaits,
	type RealTerminal,
	SUITE_TIMEOUT_MS,
	sessionMessages,
	sessionState,
	startRealTerminal,
	type TerminalOptions,
	tmuxAvailable,
	until,
} from "./real-terminal.ts";

/**
 * The interactive CLI as a user runs it, in a real terminal (tmux), on the scripted model: how it ends. Each way out is
 * checked by what it leaves behind: the exit code a shell reads, the terminal modes the TUI turned on and must turn off,
 * the session file, and every process the CLI started (none may outlive it).
 */
let endpoint: Endpoint;
vi.setConfig({ testTimeout: SUITE_TIMEOUT_MS, hookTimeout: SUITE_TIMEOUT_MS });

beforeAll(async () => {
	endpoint = await startEndpoint();
});
afterAll(async () => {
	await endpoint?.close();
});
const terminals: RealTerminal[] = [];
afterEach(async (context) => {
	if (context.task.result?.state === "fail") {
		console.error(`Still waiting for: ${pendingWaits().join("; ") || "nothing"}`);
		for (const term of terminals)
			console.error(`--- CLI ${term.pid} (${alive(term.pid) ? "running" : "gone"})\n${term.screen()}`);
	}
	terminals.length = 0;
	await disposeTerminals();
	await killEverything();
	endpoint.requests.length = 0;
});

/** The running session's footer: its context gauge. Only a readiness wait, never an assertion. */
const FOOTER = /\bctx\b/;

/** Waits until the session says nothing runs: the state `/quit` checks before it asks to stop a reply. */
const settled = (term: RealTerminal) => until(async () => (await sessionState(term)) === "idle", "the session to idle");

/** An interactive session in a fresh sandbox, ready for input. */
async function session(options?: TerminalOptions): Promise<RealTerminal> {
	const box = sandbox(endpoint);
	seedTrust(box);
	const term = await startRealTerminal(box, options);
	terminals.push(term);
	await term.until(FOOTER, "the session to be ready");
	await settled(term);
	return term;
}

const requestsOf = (steps: readonly Step[]) => {
	const source = script(steps).slice("B64SCRIPT:".length);
	return endpoint.requests.filter((request) => request.script === source);
};

/** Submits a prompt that runs `steps` and resolves, with the prompt, once the model received its request. */
async function submit(term: RealTerminal, label: string, steps: readonly Step[]): Promise<string> {
	const prompt = `${label} ${script(steps)}`;
	term.type(prompt);
	term.keys("Enter");
	await until(() => requestsOf(steps).length > 0, `the model request for ${label}`);
	return prompt;
}

const replied = (term: RealTerminal, reply: string) =>
	sessionMessages(term.box).some((message) => message.role === "assistant" && message.text === reply);

/** Runs `steps` as one whole turn ending in `reply`, and waits until the session file holds it and nothing runs. */
async function turn(term: RealTerminal, reply: string, steps: readonly Step[] = [{ text: reply }]): Promise<string> {
	const prompt = await submit(term, "answer", steps);
	await until(() => replied(term, reply), `"${reply}" in the session file`);
	await settled(term);
	return prompt;
}

/** Waits until a process the CLI started matches `command`: a leak check that saw nothing would prove nothing. */
const started = (term: RealTerminal, command: RegExp) =>
	until(async () => (await term.watch.snapshot()).some((row) => command.test(row.command)), `a process ${command}`);

/** Starts a background `sleep 300` job in a turn of its own. */
async function backgroundJob(term: RealTerminal): Promise<string> {
	const prompt = await turn(term, "JOB-STARTED", [
		{ tool: "bash", args: { command: "sleep 300", background: true } },
		{ text: "JOB-STARTED" },
	]);
	await started(term, /\bsleep 300\b/);
	return prompt;
}

/** `/quit`, answering yes when the session asks whether to stop running work. */
async function quitStoppingWork(term: RealTerminal): Promise<void> {
	term.type("/quit");
	term.keys("Enter");
	await term.until("Running work", "the confirmation");
	// The answers are No, Yes.
	term.keys("2", "Enter");
}

/** The modes every interactive start turns on (fullscreen is the default): proof that the byte log saw the start. */
const STARTUP_MODES = ["alternateScreen", "bracketedPaste", "hiddenCursor", "mouseTracking"];

/** Exit code, terminal modes and processes after the CLI ended with its terminal still open. */
async function expectCleanExit(term: RealTerminal, code: number): Promise<void> {
	expect(await term.exited()).toBe(code);
	const modes = term.modes();
	expect(modes.turnedOn).toEqual(expect.arrayContaining(STARTUP_MODES));
	expect(modes.leftOn).toEqual([]);
	await expectNoSurvivors(term.watch);
}

/** The session file holds the prompt and, when given, the reply. */
function expectSaved(term: RealTerminal, prompt: string, reply?: string): void {
	const messages = sessionMessages(term.box);
	expect(messages.some((message) => message.role === "user" && message.text.includes(prompt))).toBe(true);
	if (reply) expect(messages.some((message) => message.role === "assistant" && message.text === reply)).toBe(true);
}

describe.skipIf(!tmuxAvailable)("quitting a real interactive session", () => {
	it("/quit exits 0, keeps the turn, restores the terminal and leaves no process", async () => {
		const term = await session();
		const prompt = await turn(term, "REPLY-QUIT");
		term.type("/quit");
		term.keys("Enter");
		await expectCleanExit(term, 0);
		expectSaved(term, prompt, "REPLY-QUIT");
	});

	it("Ctrl+D on an empty prompt exits 0, keeps the turn, restores the terminal and leaves no process", async () => {
		const term = await session();
		const prompt = await turn(term, "REPLY-CTRL-D");
		term.keys("C-d");
		await expectCleanExit(term, 0);
		expectSaved(term, prompt, "REPLY-CTRL-D");
	});

	it("Ctrl+C twice exits 0, keeps the turn, restores the terminal and leaves no process", async () => {
		const term = await session();
		const prompt = await turn(term, "REPLY-CTRL-C");
		// The API may already be idle while the terminal still consumes run.settled.
		// In the busy editor Ctrl+C interrupts the run. Exercise the idle exit binding.
		await term.until(
			(screen) => screen.includes("REPLY-CTRL-C") && /╭─+ octocode ─+/.test(screen),
			"the idle editor after the reply",
		);
		term.keys("C-c", "C-c");
		await expectCleanExit(term, 0);
		expectSaved(term, prompt, "REPLY-CTRL-C");
	});
});

describe.skipIf(!tmuxAvailable)("quitting with work still running", () => {
	it("/quit stops a background bash job", async () => {
		const term = await session();
		const prompt = await backgroundJob(term);
		await quitStoppingWork(term);
		await expectCleanExit(term, 0);
		expectSaved(term, prompt, "JOB-STARTED");
	});

	it("/quit stops a connected stdio MCP server", async () => {
		// The built-in research server is a stdio server the session connects at start.
		const term = await session({ env: { OCTOCODE_MCP: "1" } });
		await started(term, /octocode-mcp$/);
		term.type("/quit");
		term.keys("Enter");
		await expectCleanExit(term, 0);
	});

	it("/quit stops a background subagent and the command it runs", async () => {
		const term = await session();
		const marker = path.join(term.box.root, "child-command.pid");
		const child: Step[] = [{ tool: "bash", args: { command: term.box.holdCommand(marker) } }, { text: "child done" }];
		const prompt = await turn(term, "CHILD-STARTED", [
			{ tool: "agent", args: { background: true, goal: "hold a command", task: script(child) } },
			{ text: "CHILD-STARTED" },
		]);
		await until(() => fs.existsSync(marker), "the child's command");
		await started(term, /child-command\.pid/);
		await quitStoppingWork(term);
		await expectCleanExit(term, 0);
		expectSaved(term, prompt, "CHILD-STARTED");
	});
});

/** A session with a background job and the stdio MCP server running, in the middle of a model stream that never ends. */
async function streamingWithWork(options?: TerminalOptions) {
	const term = await session({ ...options, env: { OCTOCODE_MCP: "1", ...options?.env } });
	await started(term, /octocode-mcp$/);
	const job = await backgroundJob(term);
	// The model's request is open and its stream started: it never sends a token.
	const prompt = await submit(term, "hold the stream", [{ hang: true }]);
	return { term, job, prompt };
}

describe.skipIf(!tmuxAvailable)("a signal while the model is streaming", () => {
	it("SIGTERM keeps the turn so far, restores the terminal and leaves no process", async () => {
		const { term, job, prompt } = await streamingWithWork();
		process.kill(term.pid, "SIGTERM");
		// 143, as headless and RPC runs exit: a supervisor reads a signalled session as stopped, not as a success.
		await expectCleanExit(term, 143);
		expectSaved(term, job, "JOB-STARTED");
		expectSaved(term, prompt);
		expect(sessionMessages(term.box).at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	});

	// With nothing else running, the code is still the signal's: 143, as headless and RPC runs exit, and 129 on a hang-up.
	it("SIGTERM exits 143, as headless and RPC runs do", async () => {
		const term = await session();
		await submit(term, "hold the stream", [{ hang: true }]);
		process.kill(term.pid, "SIGTERM");
		expect(await term.exited()).toBe(143);
	});

	it.each([
		{ how: "the shell passes the hangup on", forwardHangup: true },
		{ how: "only failing terminal reads and writes tell", forwardHangup: false },
	])("a closed terminal ($how) exits 129, keeps the prompt and leaves no process", async ({ forwardHangup }) => {
		const { term, job, prompt } = await streamingWithWork({ forwardHangup });
		term.hangUp();
		expect(await term.exited()).toBe(129);
		await expectNoSurvivors(term.watch);
		expectSaved(term, job, "JOB-STARTED");
		expectSaved(term, prompt);
	});
});
