import { url as inspectorUrl } from "node:inspector";
import { Worker } from "node:worker_threads";

/** How long a terminal mode switch may hold the main thread on the way out before the process is ended. */
export const TERMINAL_RESTORE_STALL_MS = 5_000;

/** The threads print nothing, and must not be piped into the terminal's streams, which would add listeners there. */
const OWN_OUTPUT = { stdout: true, stderr: true } as const;

/** Runs on its own thread, so its timer still fires while the main thread is blocked inside a system call. */
const GUARD = `
const { workerData } = require("node:worker_threads");
setTimeout(() => process.kill(process.pid, "SIGKILL"), workerData.ms);
`;

/**
 * Runs `run` and ends the process if it holds the main thread for longer than `ms`.
 *
 * For calls made while exiting that can block without limit. Leaving raw mode waits for the terminal to read pending
 * output (libuv sets the mode with `TCSADRAIN`), so a terminal that stopped reading froze the process there forever,
 * with the session still registered and its children still running. No timer on the main thread can end such a wait.
 * A kill skips exit hooks: the terminal that is not reading could not have shown their output either.
 *
 * Without worker threads `run` is called unguarded.
 */
export function endIfStalled<T>(run: () => T, ms: number = TERMINAL_RESTORE_STALL_MS): T {
	let guard: Worker | undefined;
	try {
		guard = new Worker(GUARD, { eval: true, execArgv: [], workerData: { ms }, ...OWN_OUTPUT });
		guard.unref();
	} catch {
		// No thread could start: the call runs as it did before the guard existed.
	}
	try {
		return run();
	} finally {
		void guard?.terminate();
	}
}

/** Under the agent directory: one JSON line for each stall of a session's main thread, whichever terminal UI it runs. */
export const STALL_LOG = "main-thread-stalls.jsonl";

/** How long the main thread of a session may stay blocked before the session is ended. */
export const MAIN_THREAD_STALL_MS = 120_000;

/** How long the main thread may miss its beat before the stall is noted, though the session goes on. */
export const SHORT_STALL_MS = 2_000;

/** How often the main thread reports that it runs, and the watch checks. */
const BEAT_MS = 1_000;

/**
 * The watch thread. The main thread counts up in `beat[0]`; a count that stands still for `limitMs` means it is
 * blocked. A tick of this thread that comes late itself means the whole process was stopped (Ctrl+Z) or the machine
 * slept: that time is not counted. It appends a line to `notePath` when a beat is missing for `shortMs` (and one when beats resume),
 * and one before ending the process, each with the main thread's JavaScript call frames (`jsStack`, from the inspector) and its native stack (`stack`) where
 * they can be read (`stackWhy` says why not), and facts that tell a busy thread from a starved machine: the CPU the process
 * used since the last beat (`cpuMs`), how late this thread's own timer ran (`tickLateMs`), the load average and the core
 * count. These are the only traces a blocked process can leave.
 */
const WATCH = `
const { workerData } = require("node:worker_threads");
const { appendFileSync, readFileSync, writeFileSync, statSync, existsSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { Session } = require("node:inspector");
const os = require("node:os");
const beat = new Int32Array(workerData.shared);
let seen = Atomics.load(beat, 0);
let since = Date.now();
let ticked = since;
let stalled = false;
let capturing = false;

// The main thread's top frames: macOS samples the process, Linux reads the kernel's view of the thread. Returns the text,
// or why there is none (a record without a stack says why: a sample that timed out is a starved machine, not a missing tool).
function captureStack(timeoutMs) {
	try {
		if (process.platform === "darwin") {
			const out = spawnSync("sample", [String(process.pid), "1", "-mayDie"], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
			if (out.error) return { why: out.error.code === "ETIMEDOUT" ? "sample timed out after " + timeoutMs + " ms" : "sample failed: " + out.error.message };
			if (typeof out.stdout !== "string" || out.stdout === "") return { why: "sample printed nothing (exit " + out.status + (out.stderr ? ": " + String(out.stderr).trim().split("\\n")[0].slice(0, 120) : "") + ")" };
			const lines = out.stdout.split("\\n");
			const start = lines.findIndex((l) => l.startsWith("Call graph:"));
			if (start < 0) return { why: "sample printed no call graph (exit " + out.status + ")" };
			const isThread = (l) => /^\\s+\\d+ Thread_\\d+/.test(l);
			const heads = [];
			for (let i = start + 1; i < lines.length; i++) {
				if (isThread(lines[i])) heads.push(i);
				else if (lines[i].startsWith("Total number in stack")) { heads.push(i); break; }
			}
			let from = heads.findIndex((i) => lines[i].includes("main-thread"));
			if (from < 0) from = 0;
			if (heads[from] === undefined) return { why: "sample call graph held no thread" };
			const end = heads[from + 1] ?? lines.length;
			const block = lines.slice(heads[from], end).filter(Boolean);
			// The blocked call is at the leaf of the heaviest branch: keep the header and the deepest lines.
			return { stack: [block[0], ...block.slice(1).slice(-(workerData.stackLines - 1))].join("\\n").slice(0, workerData.stackBytes) };
		}
		if (process.platform === "linux") {
			for (const file of ["/proc/" + process.pid + "/task/" + process.pid + "/stack", "/proc/" + process.pid + "/wchan"]) {
				try {
					const text = readFileSync(file, "utf8").trim();
					if (text) return { stack: (file.endsWith("wchan") ? "wchan: " : "") + text.slice(0, workerData.stackBytes) };
				} catch {}
			}
			return { why: "the kernel gave no stack or wait channel" };
		}
		return { why: "no native stack on " + process.platform };
	} catch (error) {
		return { why: "stack capture threw: " + (error && error.message) };
	}
}

// What separates a busy thread from a starved machine: CPU the process used since the last healthy beat (a loop burns it,
// a blocked call or a starved process does not), how late this thread's own timer ran (it is late only when the whole
// process or machine was stalled, not when only the main thread was), and the machine's load.
const cpuNow = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
let cpuAtBeat = cpuNow();
let lateMs = 0;
function facts() {
	return { cpuMs: Math.round(cpuNow() - cpuAtBeat), tickLateMs: Math.round(lateMs), load1: Math.round(os.loadavg()[0] * 100) / 100, cores: os.availableParallelism ? os.availableParallelism() : os.cpus().length };
}

// The main thread's JS call frames, innermost first. A paused debugger stops a thread that is running JavaScript at its next
// interrupt check, so a busy loop answers at once; a thread inside a system call cannot, and yields undefined at the timeout.
// The debugger is disabled again either way (that also resumes a thread paused late), and the session is always closed.
let lastJs = 0;
function captureJsStack() {
	const now = Date.now();
	if (now - lastJs < workerData.jsMinGapMs) return Promise.resolve(undefined);
	lastJs = now;
	return new Promise((resolve) => {
		let session;
		try {
			session = new Session();
			session.connectToMainThread();
		} catch {
			resolve(undefined);
			return;
		}
		let settled = false;
		const closeSession = () => { try { session.disconnect(); } catch {} };
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
			try { session.post("Debugger.disable", closeSession); } catch { closeSession(); }
			// A main thread that never answers must not keep the session open for good.
			setTimeout(closeSession, workerData.jsCloseMs).unref();
		};
		const timer = setTimeout(() => finish(undefined), workerData.jsTimeoutMs);
		session.on("Debugger.paused", (message) => {
			const frames = message.params.callFrames.slice(0, workerData.jsFrames).map((frame) => {
				const where = frame.url ? frame.url + ":" + (frame.location.lineNumber + 1) + ":" + (frame.location.columnNumber + 1) : "native";
				return (frame.functionName || "(anonymous)") + " (" + where + ")";
			});
			finish(frames.join("\\n").slice(0, workerData.stackBytes));
		});
		try {
			session.post("Debugger.enable", () => { if (!settled) try { session.post("Debugger.pause"); } catch {} });
		} catch {
			finish(undefined);
		}
	});
}

// Keeps the note file bounded: past the size cap only its last lines stay.
function note(fields) {
	if (!workerData.notePath) return;
	try {
		try {
			if (statSync(workerData.notePath).size > workerData.noteMaxBytes) {
				const lines = readFileSync(workerData.notePath, "utf8").split("\\n").filter(Boolean);
				writeFileSync(workerData.notePath, lines.slice(-workerData.noteKeepLines).join("\\n") + "\\n", { mode: 0o600 });
			}
		} catch {}
		appendFileSync(workerData.notePath, JSON.stringify({
			time: new Date().toISOString(),
			pid: process.pid,
			title: process.title,
			cwd: workerData.cwd,
			...fields,
		}) + "\\n", { mode: 0o600 });
	} catch {}
}

// A raw timer: this source runs in a worker thread, which cannot reach the main thread's shared clock.
setInterval(() => {
	if (capturing) return;
	const now = Date.now();
	if (now - ticked > workerData.beatMs * 5) { since = now; cpuAtBeat = cpuNow(); lateMs = 0; }
	lateMs = Math.max(lateMs, now - ticked - workerData.beatMs);
	ticked = now;
	const count = Atomics.load(beat, 0);
	if (count !== seen) {
		seen = count;
		if (stalled) {
			stalled = false;
			note({ blockedMs: now - since, action: "recovered", ...facts() });
		}
		since = now;
		cpuAtBeat = cpuNow();
		lateMs = 0;
		return;
	}
	const blocked = now - since;
	if (blocked >= workerData.limitMs) {
		const measured = facts();
		// Sampling can outlast the stall. A fresh heartbeat invalidates the decision to end the session.
		const { stack, why } = captureStack(workerData.endSampleTimeoutMs);
		if (Atomics.load(beat, 0) !== seen) {
			ticked = Date.now();
			return;
		}
		// If even the profiler overran its timeout, let the normal late-tick check handle a suspended machine.
		if (Date.now() - now > workerData.endSampleTimeoutMs + workerData.beatMs * 5) return;
		note({
			blockedMs: Date.now() - since,
			action: "ended the process: its main thread was blocked",
			...measured,
			...(stack ? { stack } : { stackWhy: why }),
		});
		process.kill(process.pid, "SIGKILL");
	}
	if (!stalled && blocked >= workerData.shortMs) {
		stalled = true;
		capturing = true;
		const measured = facts();
		captureJsStack().then((jsStack) => {
			const { stack, why } = captureStack(workerData.sampleTimeoutMs);
			note({
				blockedMs: blocked,
				action: "stalled",
				...measured,
				...(jsStack ? { jsStack } : {}),
				...(stack ? { stack } : { stackWhy: why }),
			});
			// Only discount the expected sampling delay. Preserve a longer gap for the late-tick check.
			const finished = Date.now();
			if (finished - now <= workerData.jsTimeoutMs + workerData.sampleTimeoutMs + workerData.beatMs * 5) ticked = finished;
			capturing = false;
		});
	}
}, workerData.beatMs);
`;

/**
 * Ends the process when its main thread stays blocked for `limitMs`, and returns what stops the watch.
 *
 * A session whose main thread is stuck inside a system call (a terminal that stopped reading, a lock that is never
 * released) cannot time itself out, answer a signal or stop its subagents: it stays registered as working while its
 * children run on. Ended, it is seen as gone: its children stop (`team/session/parent.ts`) and its registration is
 * reaped. Nothing is watched under a debugger, where a paused main thread is intended.
 */
export function watchMainThread(
	options: { limitMs?: number; shortMs?: number; beatMs?: number; notePath?: string } = {},
): () => void {
	if (inspectorUrl()) return () => undefined;
	let watch: Worker;
	const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
	try {
		watch = new Worker(WATCH, {
			eval: true,
			execArgv: [],
			...OWN_OUTPUT,
			workerData: {
				shared,
				beatMs: options.beatMs ?? BEAT_MS,
				shortMs: options.shortMs ?? SHORT_STALL_MS,
				sampleTimeoutMs: 8_000,
				endSampleTimeoutMs: 20_000,
				stackLines: 40,
				jsTimeoutMs: 300,
				jsCloseMs: 10_000,
				jsMinGapMs: 10_000,
				jsFrames: 30,
				stackBytes: 4_096,
				noteMaxBytes: 256 * 1024,
				noteKeepLines: 200,
				limitMs: options.limitMs ?? MAIN_THREAD_STALL_MS,
				notePath: options.notePath,
				cwd: process.cwd(),
			},
		});
	} catch {
		return () => undefined;
	}
	watch.unref();
	const beat = new Int32Array(shared);
	const beatMs = options.beatMs ?? BEAT_MS;
	// oxlint-disable-next-line no-restricted-globals -- the beat proves the main thread's loop turns, for a watcher in a worker thread: it needs its own timer
	const timer = setInterval(() => Atomics.add(beat, 0, 1), beatMs);
	timer.unref();
	return () => {
		clearInterval(timer);
		void watch.terminate();
	};
}
