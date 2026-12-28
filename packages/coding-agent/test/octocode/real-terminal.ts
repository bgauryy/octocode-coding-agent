import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { killPrivateTmuxServer } from "../../../tui/test/helpers/real-tmux.ts";
import { ApiClient } from "../../src/octocode/api/client.ts";
import { apiDir, listInstances } from "../../src/octocode/api/registry.ts";
import type { Sandbox } from "./e2e-real-process-harness.ts";

/** Longer than the editor holds a burst of typed characters open as one paste. */
const PASTE_GUARD_MS = 100;

/**
 * The real interactive CLI in a real terminal: the source CLI (the invocation the other real-process suites use) on the
 * sandbox's scripted model and isolated `HOME`, in a private tmux server. Nothing is faked but the model and the
 * terminal emulator: the process, its signal handlers, its children and its exit code are the ones a user gets.
 *
 * The CLI runs under a small launcher in the place of the user's shell (`LAUNCHER`): it holds until the pane's raw
 * output is being recorded, so the byte log starts at the CLI's first write, and it records the CLI's exit code once it
 * ends, also after a hangup: the pane may be gone by then (`tmux kill-session`), the launcher is not.
 */

/** Every wait of a real-terminal suite: suites set it as their `testTimeout`, so a wait never gives up before the test. */
export const SUITE_TIMEOUT_MS = 120_000;
/**
 * How long a process the CLI stopped on its way out may take to finish dying before it counts as a survivor: longer than
 * the longest stop grace the product gives a child (a subagent's 5 s before SIGKILL).
 */
export const SETTLE_MS = 15_000;

export const tmuxAvailable = spawnSync("tmux", ["-V"]).status === 0;

const RESOLVER = pathToFileURL(fileURLToPath(new URL("../../scripts/source-resolver.ts", import.meta.url))).href;
const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const POLL_MS = 40;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** What the waits still running are for: a test that hits its own timeout first can name them (`pendingWaits`). */
const waiting = new Set<string>();
export const pendingWaits = (): string[] => [...waiting];

/** Waits for a condition a real process will reach; only the suite's timeout bounds it. */
export async function until<T>(
	probe: () => T | undefined | false | Promise<T | undefined | false>,
	what: string,
	ms = SUITE_TIMEOUT_MS,
	detail: () => string = () => "",
): Promise<T> {
	const deadline = Date.now() + ms;
	const label = `${what} (since ${new Date().toISOString()})`;
	waiting.add(label);
	try {
		for (;;) {
			const value = await probe();
			if (value !== undefined && value !== false) return value;
			if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.${detail() ? `\n${detail()}` : ""}`);
			await pause(POLL_MS);
		}
	} finally {
		waiting.delete(label);
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Terminal modes, read from the bytes the CLI wrote.

/** A terminal mode a TUI turns on and must turn off again before it hands the terminal back. */
export type TerminalMode =
	| "alternateScreen"
	| "bracketedPaste"
	| "mouseTracking"
	| "focusEvents"
	| "hiddenCursor"
	| "kittyKeyboard"
	| "modifyOtherKeys"
	| "synchronizedOutput"
	| "pushedTitle";

const DEC_MODES: Record<number, TerminalMode> = {
	47: "alternateScreen",
	1047: "alternateScreen",
	1049: "alternateScreen",
	2004: "bracketedPaste",
	1000: "mouseTracking",
	1001: "mouseTracking",
	1002: "mouseTracking",
	1003: "mouseTracking",
	1005: "mouseTracking",
	1006: "mouseTracking",
	1015: "mouseTracking",
	1004: "focusEvents",
	2026: "synchronizedOutput",
};

export interface ModeReport {
	/** Every mode the output turned on at some point. */
	turnedOn: TerminalMode[];
	/** The modes still on after the last byte: each must be empty once the CLI exited. */
	leftOn: TerminalMode[];
	/** Kitty keyboard flags pushed and not popped, and titles pushed and not popped. */
	kittyDepth: number;
	titleDepth: number;
}

/**
 * Replays the CSI sequences that switch terminal modes: DEC private modes (`CSI ? n h/l`, one or more per sequence),
 * the Kitty keyboard stack (`CSI > flags u` pushes, `CSI < n u` pops n), xterm modifyOtherKeys (`CSI > 4 ; n m`), the
 * window title stack (`CSI 22 ; 0 t` / `CSI 23 ; 0 t`) and a full reset (`ESC c`). Mouse tracking is on while any of
 * its DEC modes is.
 */
export function terminalModes(output: string): ModeReport {
	const dec = new Map<number, boolean>();
	const turnedOn = new Set<TerminalMode>();
	let kittyDepth = 0;
	let titleDepth = 0;
	let modifyOtherKeys = false;
	let hiddenCursor = false;
	const reset = () => {
		dec.clear();
		kittyDepth = 0;
		titleDepth = 0;
		modifyOtherKeys = false;
		hiddenCursor = false;
	};
	for (const match of output.matchAll(/\x1bc|\x1b\[([?<>=]?)([0-9;]*)([A-Za-z])/g)) {
		if (match[0] === "\x1bc") {
			reset();
			continue;
		}
		const [, prefix, rawParams, final] = match;
		const params = rawParams ? rawParams.split(";").map((part) => (part === "" ? 0 : Number(part))) : [];
		if (prefix === "?" && (final === "h" || final === "l")) {
			for (const param of params) {
				if (param === 25) {
					hiddenCursor = final === "l";
					if (hiddenCursor) turnedOn.add("hiddenCursor");
					continue;
				}
				const mode = DEC_MODES[param];
				if (!mode) continue;
				dec.set(param, final === "h");
				if (final === "h") turnedOn.add(mode);
			}
		} else if (prefix === ">" && final === "u") {
			kittyDepth += 1;
			turnedOn.add("kittyKeyboard");
		} else if (prefix === "<" && final === "u") {
			kittyDepth = Math.max(0, kittyDepth - (params[0] || 1));
		} else if (prefix === ">" && final === "m" && params[0] === 4) {
			modifyOtherKeys = (params[1] ?? 0) > 0;
			if (modifyOtherKeys) turnedOn.add("modifyOtherKeys");
		} else if (prefix === "" && final === "t" && (params[0] === 22 || params[0] === 23)) {
			if (params[0] === 22) {
				titleDepth += 1;
				turnedOn.add("pushedTitle");
			} else titleDepth = Math.max(0, titleDepth - 1);
		}
	}
	const leftOn = new Set<TerminalMode>();
	for (const [param, on] of dec) if (on) leftOn.add(DEC_MODES[param]);
	if (hiddenCursor) leftOn.add("hiddenCursor");
	if (kittyDepth > 0) leftOn.add("kittyKeyboard");
	if (modifyOtherKeys) leftOn.add("modifyOtherKeys");
	if (titleDepth > 0) leftOn.add("pushedTitle");
	return { turnedOn: [...turnedOn].sort(), leftOn: [...leftOn].sort(), kittyDepth, titleDepth };
}

// ---------------------------------------------------------------------------------------------------------------------
// Processes: what the CLI started, and what of it outlives the CLI.

export interface ProcessRecord {
	pid: number;
	ppid: number;
	pgid: number;
	/** `ps` start time: with the pid, it tells a survivor from a later process that reused the pid. */
	started: string;
	command: string;
}

const execFileAsync = promisify(execFile);

/** `ps -o pid,ppid,pgid,lstart,command` for every process, without blocking this process's event loop. */
async function processTable(): Promise<ProcessRecord[]> {
	const { stdout } = await execFileAsync("ps", ["-axww", "-o", "pid=,ppid=,pgid=,lstart=,command="], {
		encoding: "utf8",
		// A busy machine lists more than execFile's 1 MB default (ENOBUFS).
		maxBuffer: 64 * 1024 * 1024,
	});
	const rows: ProcessRecord[] = [];
	for (const line of stdout.split("\n")) {
		// lstart is five words: `Mon Nov 30 02:30:47 2026`.
		const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
		if (!row) continue;
		rows.push({
			pid: Number(row[1]),
			ppid: Number(row[2]),
			pgid: Number(row[3]),
			started: row[4].replace(/\s+/g, " "),
			command: row[5],
		});
	}
	return rows;
}

/** The processes below `root` in `table`: its children, theirs, and every other member of a group one of them leads or shares. */
function descendantsIn(table: readonly ProcessRecord[], root: number): ProcessRecord[] {
	const found = new Map<number, ProcessRecord>();
	const byParent = new Map<number, ProcessRecord[]>();
	for (const row of table) byParent.set(row.ppid, [...(byParent.get(row.ppid) ?? []), row]);
	const queue = [...(byParent.get(root) ?? [])];
	while (queue.length) {
		const row = queue.shift()!;
		if (found.has(row.pid)) continue;
		found.set(row.pid, row);
		queue.push(...(byParent.get(row.pid) ?? []));
	}
	const groups = new Set([...found.values()].map((row) => row.pgid));
	const rootRow = table.find((row) => row.pid === root);
	if (rootRow) groups.add(rootRow.pgid);
	for (const row of table)
		if (groups.has(row.pgid) && row.pid !== root && row.pid !== rootRow?.ppid && !found.has(row.pid))
			found.set(row.pid, row);
	return [...found.values()];
}

const format = (rows: readonly ProcessRecord[]) =>
	rows.map((row) => `${row.pid} pgid=${row.pgid} ppid=${row.ppid} ${row.command}`).join("\n");

/**
 * Samples the process table while `root` runs and keeps every process ever seen below it, so a child the CLI
 * started and detached (its own session and group, as bash jobs, subagents and MCP servers are) is still known once the
 * CLI is gone and the child was reparented to init. `survivors()` is what of it is still alive, by pid and start time.
 */
export class DescendantWatch {
	readonly seen = new Map<number, ProcessRecord>();
	readonly root: number;
	private running = true;
	private readonly loop: Promise<void>;

	constructor(root: number) {
		this.root = root;
		this.loop = this.sample();
	}

	private async sample(): Promise<void> {
		while (this.running) {
			await this.snapshot();
			if (!alive(this.root)) break;
			await pause(POLL_MS);
		}
	}

	/** The descendants alive now (also remembered). */
	async snapshot(): Promise<ProcessRecord[]> {
		const now = descendantsIn(await processTable(), this.root);
		for (const row of now) if (!this.seen.has(row.pid)) this.seen.set(row.pid, row);
		return now;
	}

	async stop(): Promise<void> {
		this.running = false;
		await this.loop;
	}

	/** Every remembered descendant that is still the same live process. */
	async survivors(): Promise<ProcessRecord[]> {
		const table = new Map((await processTable()).map((row) => [row.pid, row]));
		return [...this.seen.values()].filter((row) => table.get(row.pid)?.started === row.started);
	}

	/** SIGKILLs every survivor: cleanup, never an assertion. */
	async killSurvivors(): Promise<void> {
		for (const row of await this.survivors()) {
			try {
				process.kill(row.pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
	}
}

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Fails unless every process seen below the CLI is gone once it exited. A process the CLI signalled on its way out gets
 * `SETTLE_MS` to finish dying; one still alive after that is a leak, named with its group and command.
 */
export async function expectNoSurvivors(watch: DescendantWatch): Promise<void> {
	await watch.stop();
	let left: ProcessRecord[] = [];
	const deadline = Date.now() + SETTLE_MS;
	do {
		left = await watch.survivors();
		if (left.length === 0) return;
		await pause(POLL_MS);
	} while (Date.now() < deadline);
	throw new Error(`${left.length} process(es) started by the CLI outlived it:\n${format(left)}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The terminal.

export interface RealTerminal {
	box: Sandbox;
	/** The CLI's pid (the node process itself, not the launcher). */
	pid: number;
	/** Started at the CLI's pid as soon as it is known. */
	watch: DescendantWatch;
	/** Every byte the CLI wrote to the terminal so far. */
	raw(): Buffer;
	/** The terminal's visible rows as tmux renders them. */
	screen(): string;
	/** tmux key names (`Enter`, `C-c`, `C-d`) or literal words. */
	keys(...keys: string[]): void;
	/** Types `text` literally, character by character. */
	type(text: string): void;
	/** Resolves with the screen once it matches; fails naming what was awaited and showing the screen. */
	until(pattern: RegExp | string | ((screen: string) => boolean), what?: string, ms?: number): Promise<string>;
	/** Resolves with the CLI's exit code (128 + n when a signal killed it) once it exits. */
	exited(): Promise<number>;
	/** The CLI's exit code, or undefined while it runs. */
	exitCode(): number | undefined;
	/** The terminal modes the output turned on, and which it left on. */
	modes(): ModeReport;
	/** Closes the terminal as a closed window does: tmux kills the session and the pane's tty hangs up. */
	hangUp(): void;
	/** Stops the tmux server and every process the CLI started: cleanup, never an assertion. */
	dispose(): Promise<void>;
}

/** Cleanups of every terminal started and not yet disposed, from the moment its tmux server exists. */
const open: Array<() => Promise<void>> = [];
let counter = 0;

/**
 * The pane's process, in the place of the user's shell: the session leader of the terminal, with the CLI as its
 * foreground job. It holds until the pane's output is recorded (`tmux wait-for`), starts the CLI with exactly the
 * sandbox's environment (and the pane's `TERM`), and records the CLI's pid and, once it ends, its exit code (128 + n
 * for a signal), also after the terminal is gone. As an interactive shell does, it passes a hangup on to the CLI (macOS
 * signals only the session leader when a terminal closes) and is itself unmoved by the terminal's job-control signals.
 */
const LAUNCHER = `"use strict";
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
execFileSync("tmux", ["wait-for", config.channel]);
const [command, ...args] = config.command;
const child = spawn(command, args, { stdio: "inherit", env: { ...config.env, TERM: process.env.TERM, LANG: "en_US.UTF-8" } });
fs.writeFileSync(config.pidFile, String(child.pid));
for (const signal of ["SIGINT", "SIGQUIT", "SIGTSTP", "SIGTTIN", "SIGTTOU"]) process.on(signal, () => {});
process.on("SIGHUP", () => {
	if (!config.forwardHangup) return;
	try {
		child.kill("SIGHUP");
	} catch {}
});
child.on("exit", (code, signal) => {
	const value = code ?? 128 + (os.constants.signals[signal] ?? 0);
	fs.writeFileSync(config.exitFile + ".tmp", String(value));
	fs.renameSync(config.exitFile + ".tmp", config.exitFile);
	process.exit(0);
});
`;

export interface TerminalOptions {
	args?: readonly string[];
	/** Added to the sandbox's environment for this CLI only. */
	env?: Record<string, string>;
	columns?: number;
	rows?: number;
	/**
	 * Whether the terminal's session leader passes a hangup on to the CLI, as an interactive shell does (the default).
	 * `false` is a leader that does not (a non-interactive wrapper): on macOS the CLI then learns of a closed terminal
	 * only from its reads and writes failing.
	 */
	forwardHangup?: boolean;
}

/** Starts the CLI interactively in a fresh tmux server and resolves once its pid is known. */
export async function startRealTerminal(box: Sandbox, options: TerminalOptions = {}): Promise<RealTerminal> {
	const id = `${process.pid}-${++counter}`;
	const socket = `octo-rt-${id}`;
	const dir = fs.mkdtempSync(path.join(box.root, "terminal-"));
	const log = path.join(dir, "output.raw");
	const pidFile = path.join(dir, "cli.pid");
	const exitFile = path.join(dir, "exit.code");
	const channel = `go-${id}`;
	const config = path.join(dir, "launch.json");
	fs.writeFileSync(
		config,
		JSON.stringify({
			pidFile,
			exitFile,
			channel,
			forwardHangup: options.forwardHangup !== false,
			env: Object.fromEntries(Object.entries({ ...box.env, ...options.env }).filter((entry) => entry[1] !== undefined)),
			command: [
				process.execPath,
				"--no-warnings",
				"--import",
				RESOLVER,
				CLI,
				"--offline",
				"--model",
				"scripted/model",
			].concat(options.args ?? []),
		}),
	);
	const launcher = path.join(dir, "launch.cjs");
	fs.writeFileSync(launcher, LAUNCHER);
	const tmux = (...args: string[]) =>
		spawnSync("tmux", ["-u", "-L", socket, ...args], {
			encoding: "utf8",
			env: { ...process.env, LANG: "en_US.UTF-8" },
		});
	const created = tmux(
		"new-session",
		"-d",
		"-s",
		"cli",
		"-x",
		String(options.columns ?? 120),
		"-y",
		String(options.rows ?? 40),
		"-c",
		box.project,
		`${quote(process.execPath)} ${quote(launcher)} ${quote(config)}`,
	);
	if (created.status !== 0) throw new Error(`tmux new-session failed: ${created.stderr}`);
	// Until the CLI's pid is known, a cleanup can only stop the server; the terminal's own `dispose` replaces it.
	let cleanup = async () => killPrivateTmuxServer(socket);
	open.push(() => cleanup());
	// A dead pane stays readable, so the screen after the CLI exits can be inspected.
	tmux("set-option", "-t", "cli", "remain-on-exit", "on");
	tmux("pipe-pane", "-O", "-t", "cli", `cat > ${quote(log)}`);
	tmux("wait-for", "-S", channel);

	const exitCode = () => {
		try {
			return Number.parseInt(fs.readFileSync(exitFile, "utf8").trim(), 10);
		} catch {
			return undefined;
		}
	};
	const raw = () => (fs.existsSync(log) ? fs.readFileSync(log) : Buffer.alloc(0));
	const screen = () => tmux("capture-pane", "-p", "-t", "cli").stdout ?? "";
	const pid = await until(
		() => {
			if (!fs.existsSync(pidFile)) return undefined;
			const value = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
			return Number.isInteger(value) ? value : undefined;
		},
		"the CLI to start",
		SUITE_TIMEOUT_MS,
		screen,
	);
	const watch = new DescendantWatch(pid);
	let disposed = false;
	const terminal: RealTerminal = {
		box,
		pid,
		watch,
		raw,
		screen,
		keys: (...keys) => void tmux("send-keys", "-t", "cli", ...keys),
		type: (text) => {
			tmux("send-keys", "-t", "cli", "-l", text);
			// tmux types faster than a person, which the editor takes for a paste: an Enter within 40 ms of it would be a
			// newline (`PasteBurst::HOLD` in `store/editor/paste.rs`). No screen change marks the end of that window.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PASTE_GUARD_MS);
		},
		until: (pattern, what = String(pattern), ms = SUITE_TIMEOUT_MS) => {
			const matches =
				typeof pattern === "function"
					? pattern
					: typeof pattern === "string"
						? (text: string) => text.includes(pattern)
						: (text: string) => pattern.test(text);
			return until(
				() => {
					const text = screen();
					return matches(text) ? text : undefined;
				},
				what,
				ms,
				() => `Screen:\n${screen()}`,
			);
		},
		exited: () => until(exitCode, "the CLI to exit", SUITE_TIMEOUT_MS, () => `Screen:\n${screen()}`),
		exitCode,
		modes: () => terminalModes(raw().toString("latin1")),
		hangUp: () => void tmux("kill-session", "-t", "cli"),
		async dispose() {
			if (disposed) return;
			disposed = true;
			killPrivateTmuxServer(socket);
			if (alive(pid) && exitCode() === undefined) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
			await watch.stop();
			await watch.killSurvivors();
		},
	};
	cleanup = () => terminal.dispose();
	return terminal;
}

/** Disposes every terminal a suite started; call it in `afterEach` so a failed test leaves nothing running. */
export async function disposeTerminals(): Promise<void> {
	for (const cleanup of open.splice(0)) await cleanup();
}

/**
 * The session's own answer to "is anything running?" (`ctx.isIdle()`, the check `/quit` asks before it stops a reply),
 * through its local API; undefined until the API is up. The sandbox's Octocode home is under its `HOME`.
 */
export async function sessionState(term: Pick<RealTerminal, "box" | "pid" | "watch">): Promise<string | undefined> {
	const folder = apiDir({ OCTOCODE_HOME: path.join(term.box.home, ".octocode", "octocodecode") });
	// In native mode the original CLI waits for the Rust launcher, whose Node child owns the API.
	// Match only that host in this terminal's process tree, never a subagent or another session.
	const instance = listInstances(folder).find(({ pid }) => {
		if (pid === term.pid) return true;
		const host = term.watch.seen.get(pid);
		return host !== undefined && term.watch.seen.get(host.ppid)?.ppid === term.pid;
	});
	if (!instance) return undefined;
	try {
		return (await new ApiClient(instance).call<{ state: string }>("status")).state;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// The session file.

export interface SessionLine {
	type: string;
	message?: { role?: string; content?: unknown; stopReason?: string };
}

/** The entries of `dir`; none once it is gone, since the app removes temporary folders while a test polls. */
function entriesOf(dir: string): fs.Dirent[] {
	try {
		return fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** Every session JSONL file under the sandbox, with its lines parsed (a half-written last line is left out). */
export function sessionFiles(box: Pick<Sandbox, "root">): Array<{ file: string; lines: SessionLine[] }> {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const entry of entriesOf(dir)) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".jsonl") && /sessions/.test(full)) files.push(full);
		}
	};
	walk(box.root);
	return files.map((file) => {
		const text = fs.readFileSync(file, "utf8");
		const lines = text
			.slice(0, text.lastIndexOf("\n") + 1)
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line) as SessionLine];
				} catch {
					return [];
				}
			});
		return { file, lines };
	});
}

/** The text of a session message's content. */
export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part: { text?: string }) => part?.text ?? "").join("");
}

/** The session messages of every session file under the sandbox, in file order. */
export function sessionMessages(
	box: Pick<Sandbox, "root">,
): Array<{ role: string; text: string; stopReason?: string }> {
	return sessionFiles(box).flatMap(({ lines }) =>
		lines
			.filter((line) => line.type === "message" && line.message?.role)
			.map((line) => ({
				role: line.message!.role!,
				text: contentText(line.message!.content),
				stopReason: line.message!.stopReason,
			})),
	);
}
