/**
 * The Rust terminal client's host (`crates/octocode-tui/WIRE.md` §3): spawns the client on the inherited fd 3, and
 * after its `hello` sends `host.meta` and `host.commands`, binds the features in `terminal-client`
 * mode, opens the application connection with the terminal's origin and sends the startup inputs. It answers the
 * client's frames until the client exits, then disposes the runtime, or, when the client or the host's own startup
 * fails, hands the same runtime back for the Node UI with the features torn down as a reload does. On every path the
 * child is gone, its pipe closed, the open dialogs closed and the runtime's hooks put back before this returns.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { TerminalHello } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { drainDbWriters } from "../../storage/database.ts";
import { getAgentDir } from "../../config.ts";
import { STALL_LOG, watchMainThread } from "../../utils/stall-guard.ts";
import { foregroundChildActive } from "../../utils/foreground-child.ts";
import type { InteractiveModeOptions } from "../interactive/interactive-mode/types.ts";
import { formatResumeCommand } from "../interactive/interactive-mode/helpers.ts";
import { armShutdownDeadline } from "../rpc/shutdown-deadline.ts";
import { handleTerminationSignals } from "../termination-signals.ts";
import { openProvidersWithoutModel } from "./accounts.ts";
import { Bridge } from "./bridge.ts";
import { captureClientOutput } from "./console.ts";
import { wantsImages } from "./meta.ts";
import { answerFrame } from "./requests.ts";
import { sendStartupInputs, type StartupInputs, type StartupProgress, unsentInputs } from "./startup-inputs.ts";
import { startupEnded, submitState } from "./submit.ts";
import { spawnClient, type SpawnClientOptions, type TerminalClient } from "./transport.ts";
import { askFolderTrust } from "./trust.ts";

export type { StartupInputs } from "./startup-inputs.ts";

/**
 * The startup inputs (sent once after the snapshot, as the Node UI sends them) and the folder-trust asker with a way
 * to ask (`folderTrustAsker(() => appMode, prompt)`), as the Node UI takes them.
 */
export interface RustTuiOptions
	extends StartupInputs, Pick<InteractiveModeOptions, "createFolderTrustAsker" | "verbose"> {
	/** The client binary, resolved before the UI was chosen (`resolveRustTuiBinary`). */
	binary: string;
	/** Where console output goes while the client runs; the agent folder's console log by default. */
	consoleLogFile?: string;
	/** A file the client records what it drops to (`--debug-log`); off when unset. */
	debugLog?: string;
	/** `regular` draws on the main screen and its scrollback (`--inline`); the full screen otherwise. */
	tuiMode?: "fullscreen" | "regular";
	/** The client's spawn options (its hello deadline, its environment). */
	spawn?: SpawnClientOptions;
	/**
	 * How long a client may outlive its channel, and then a SIGTERM, before it is stopped harder; by default 5 s after
	 * the channel closed (it drains input and prints its transcript) and 2 s after a SIGTERM.
	 */
	exitGraceMs?: number;
	/** Ends the process after a termination signal; `process.exit` by default. */
	exit?: (code: number) => void;
}

export type RustTuiOutcome =
	/** The client exited on its own; the runtime is disposed and the resume hint printed. */
	| { kind: "exited"; code: number }
	/**
	 * Start the Node UI on the same runtime with `inputs`. `started` says whether the client got as far as the
	 * handshake: then the features were torn down, and `inputs` holds only what the client never got to (a startup
	 * prompt is never sent twice).
	 */
	| { kind: "fallback"; reason: string; started: boolean; inputs: StartupInputs };

/** How long a client may keep running after it closed its channel. */
const CLOSED_GRACE_MS = 5000;
/** How long a client may take to exit after a SIGTERM before it is killed. */
const TERM_GRACE_MS = 2000;

/**
 * What a client that died by a signal leaves on: its modes (keyboard flags, mouse and focus reports, bracketed paste,
 * alternate scroll), a hidden cursor and the alternate screen. Its own exit path writes these; after a signal death
 * nothing did, so the next UI or the shell would start on them.
 */
const CLIENT_MODES_OFF =
	"\x1b[<u\x1b[?1007l\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?2004l\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l";

/** Thrown from the reload's last step: the fresh runner stays unstarted, so the Node UI starts it once. */
class UnstartedRunner extends Error {}

/**
 * Tears the features down as a reload does (`session_shutdown`, a fresh runner) but stops before the reloaded features
 * start, so the Node UI's `bindFeatures` emits the one `session_start` the fresh runner gets.
 */
async function releaseFeatures(session: AgentSession): Promise<void> {
	// Replacing the tools under a running reply is unsafe, and nobody can see it now.
	if (session.isStreaming) await session.abort();
	try {
		await session.reload({
			beforeSessionStart: () => {
				throw new UnstartedRunner("The Node terminal UI starts the reloaded features");
			},
		});
	} catch (error) {
		if (!(error instanceof UnstartedRunner)) throw error;
	}
}

/** `exited`, or `"running"` when the client is still running after `ms`. */
async function exitWithin(exited: Promise<number | null>, ms: number): Promise<number | null | "running"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			exited,
			new Promise<"running">((resolve) => {
				timer = setTimeout(() => resolve("running"), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Waits for a client that was told to stop; one still running after `ms` is killed. */
async function stopClient(client: TerminalClient, exited: Promise<number | null>, ms: number) {
	const code = await exitWithin(exited, ms);
	if (code !== "running") return code;
	client.kill("SIGKILL");
	return exited;
}

/** A client that died by a signal restored nothing: leave its modes so the next UI or the shell starts clean. */
function restoreTerminalAfter(code: number | null): void {
	if (code !== null) return;
	if (process.stdout.isTTY) process.stdout.write(CLIENT_MODES_OFF);
	// The line discipline too: it was left raw, and a later raw-mode switch would take raw as the mode to restore.
	if (process.stdin.isTTY) spawnSync("stty", ["sane"], { stdio: ["inherit", "ignore", "ignore"] });
}

/** What went wrong in the bridge while the client held the screen, said once the screen is free again. */
function reportFaults(bridge: Bridge): void {
	for (const fault of bridge.faults) process.stderr.write(`octocode: terminal bridge: ${fault.message}\n`);
}

/** A spawn that never ran (no such binary, no permission): no terminal was touched. */
const isSpawnFailure = (error: unknown): boolean =>
	typeof (error as NodeJS.ErrnoException | undefined)?.syscall === "string" &&
	(error as NodeJS.ErrnoException).syscall?.startsWith("spawn") === true;

/**
 * The client's exit code when the host's channel ended while the user was still there (`HOST_ENDED_EXIT_CODE` in
 * `crates/octocode-tui/src/store.rs`). The host closed it, so this is not a client crash and the Node UI does not start.
 */
export const HOST_ENDED_EXIT_CODE = 69;

export async function runRustTuiMode(runtime: AgentSessionRuntime, options: RustTuiOptions): Promise<RustTuiOutcome> {
	// A host whose main thread blocks cannot answer the client or stop its children: the watch records the stall and
	// ends the session. It stops with this mode, so the Node UI a fallback starts brings its own.
	const stopWatch = watchMainThread({ notePath: join(getAgentDir(), STALL_LOG) });
	try {
		return await serveRustTui(runtime, options);
	} finally {
		stopWatch();
	}
}

async function serveRustTui(runtime: AgentSessionRuntime, options: RustTuiOptions): Promise<RustTuiOutcome> {
	const exit = options.exit ?? ((code: number) => process.exit(code));
	const closedGraceMs = options.exitGraceMs ?? CLOSED_GRACE_MS;
	const termGraceMs = options.exitGraceMs ?? TERM_GRACE_MS;
	const settings = runtime.session.settingsManager;
	let client: TerminalClient;
	try {
		const args = [
			...(wantsImages(settings) ? ["--images"] : []),
			...(options.debugLog ? ["--debug-log", options.debugLog] : []),
			...(options.tuiMode === "regular" ? ["--inline"] : []),
		];
		client = spawnClient(options.binary, args, options.spawn);
	} catch (error) {
		// A spawn refused at once (bad arguments, a platform without fd passing): nothing ran.
		return {
			kind: "fallback",
			reason: `The Rust terminal UI did not start: ${errorMessage(error)}`,
			started: false,
			inputs: unsentInputs(options, { notices: false, prompts: 0 }),
		};
	}
	let running = true;
	const exited = client.exited.then((code) => {
		running = false;
		return code;
	});
	// From the spawn on, until the process is gone, the screen is the client's: it takes the alternate screen before
	// its hello and keeps it while it restores the terminal after closing its channel.
	const restoreOutput = captureClientOutput(() => running, options.consoleLogFile);

	let bridge: Bridge | undefined;
	let release = () => {};
	let signalled: Promise<void> | undefined;
	/** A SIGINT was handed to the client: its exit by that signal ends the session as the signal would. */
	let interrupted = false;
	const removeSignals = handleTerminationSignals(
		(signal, code) => {
			// A second signal while the first shutdown waits ends the process at once, as in RPC mode.
			if (signalled) return exit(code);
			signalled = shutdownOnSignal({ runtime, client, exited, bridge, signal, code, graceMs: termGraceMs, exit });
		},
		(signal) => {
			// A Ctrl+C reaches this process only while the terminal is in cooked mode (the client in raw mode reads it as
			// a key), so a program on the terminal owns it: a child the host started, or the client's own editor run. The
			// client decides: it ignores SIGINT while an editor holds the terminal and ends with 130 otherwise.
			if (signal !== "SIGINT" || signalled || !bridge) return true;
			if (!foregroundChildActive()) {
				interrupted = true;
				client.kill("SIGINT");
			}
			return false;
		},
	);
	try {
		let hello: TerminalHello;
		try {
			hello = await client.hello;
		} catch (error) {
			// The transport has already sent SIGTERM; a client that ignores it is killed.
			const code = await stopClient(client, exited, termGraceMs);
			if (signalled) {
				await signalled;
				return { kind: "exited", code: 1 };
			}
			if (!isSpawnFailure(error)) restoreTerminalAfter(code);
			return {
				kind: "fallback",
				reason: `The Rust terminal UI did not start: ${errorMessage(error)}`,
				started: false,
				inputs: unsentInputs(options, { notices: false, prompts: 0 }),
			};
		}

		const live = new Bridge(runtime, client, hello, options.verbose === true);
		bridge = live;
		const input = live.queue;
		const state = submitState(input);
		const progress: StartupProgress = { notices: false, prompts: 0 };
		const previousAsk = runtime.folderAdmission.ask;
		let hooked = false;
		/** The session is bound and its stream open: a frame other than a dialog's answer waits for this. */
		const ready = Promise.withResolvers<void>();
		release = () => {
			release = () => {};
			if (hooked) {
				runtime.setBeforeSessionInvalidate(undefined);
				runtime.setRebindSession(undefined);
				runtime.folderAdmission.ask = previousAsk;
			}
			state.unwatchPrompt?.();
			live.close();
			ready.resolve();
		};

		// The client's frames are read from the handshake on, so a dialog a feature asks as it starts (`session_start`)
		// is answered while the features bind.
		const served = Promise.withResolvers<void>();
		live.run(async () => {
			try {
				for await (const frame of client.frames)
					live.run(async () => {
						if (frame.type !== "ui.response" && frame.type !== "ui.hold") {
							await ready.promise;
							if (live.closed) return;
						}
						await answerFrame(live, frame, state);
					});
			} finally {
				// Nothing answers a dialog from here on: one a starting feature waits for closes with its default.
				live.pendingDialogs.cancelAll();
				served.resolve();
			}
		});
		// The host's own startup failing after the handshake leaves a client holding the screen: it is stopped, and the
		// Node UI starts on the same runtime with the failure as its reason.
		let startFailure: string | undefined;
		try {
			live.greet();
			await live.bind();
			// A theme the features brought may be the one the setting names.
			live.refreshTheme();
			input.follow(runtime.session);
			hooked = true;
			// The outgoing session's queue would be discarded with it: it is carried, as the Node UI carries it.
			runtime.setBeforeSessionInvalidate(() => input.carry(live.port.invoke("clearQueue")));
			runtime.setRebindSession(() => live.rebind());
			if (options.createFolderTrustAsker)
				runtime.folderAdmission.ask = options.createFolderTrustAsker((ask) => askFolderTrust(live.dialogs, ask));
			const snapshotSent = live.connect();
			ready.resolve();
			live.send(live.footer.frame());
			// After the snapshot: the client takes the whole queue from here on.
			live.run(async () => {
				await snapshotSent;
				input.publish();
			});
			// After the snapshot, so the client draws the startup notices and prompts in the session it shows. A line typed
			// meanwhile waits for them (`submit.ts`).
			live.run(async () => {
				await snapshotSent;
				try {
					await sendStartupInputs(live, options, progress);
				} finally {
					startupEnded(live, state);
				}
			});
			// No usable model (a fresh install): the provider page opens by itself, as at the Node UI's start.
			if (!runtime.session.model)
				live.run(async () => {
					await snapshotSent;
					await openProvidersWithoutModel(live);
				});
		} catch (error) {
			startFailure = `The Rust terminal UI did not start: ${errorMessage(error)}`;
			client.kill("SIGTERM");
		}
		const code = await (startFailure !== undefined
			? stopClient(client, exited, termGraceMs)
			: Promise.race([
					exited,
					// The channel closed: the client is leaving. One that stays is told to stop, then killed.
					served.promise.then(async () => {
						if ((await exitWithin(exited, closedGraceMs)) !== "running") return exited;
						client.kill("SIGTERM");
						return stopClient(client, exited, termGraceMs);
					}),
				]));
		const requested = live.shutdownRequested;
		// Open dialogs close with their defaults; nothing reaches the client from here on.
		release();
		// The client ended by the SIGINT it was handed (130, or the signal itself before its handlers ran).
		if (!signalled && interrupted && (code === 130 || code === null))
			signalled = shutdownOnSignal({
				runtime,
				client,
				exited,
				bridge,
				signal: "SIGINT",
				code: 130,
				graceMs: termGraceMs,
				exit,
			});
		// The signal's shutdown disposes the runtime and exits the process with the signal's code.
		if (signalled) {
			await signalled;
			return { kind: "exited", code: 1 };
		}
		restoreTerminalAfter(code);
		if (startFailure !== undefined || (code !== 0 && code !== HOST_ENDED_EXIT_CODE && !requested)) {
			// A failed start or a crash: open dialogs closed above; the startup inputs already sent are not sent again.
			await releaseFeatures(runtime.session);
			await live.settle(2000);
			reportFaults(live);
			return {
				kind: "fallback",
				reason: startFailure ?? `The Rust terminal UI exited with ${code === null ? "a signal" : `code ${code}`}.`,
				started: true,
				inputs: unsentInputs(options, progress),
			};
		}
		await runtime.dispose();
		await live.settle(2000);
		const resume = formatResumeCommand(runtime.session.sessionManager);
		if (resume) process.stdout.write(`To resume this session: ${resume}\n`);
		await drainDbWriters();
		reportFaults(live);
		// A host that ended under the client is a failed session: the process says so, and no second UI starts.
		return { kind: "exited", code: code === HOST_ENDED_EXIT_CODE ? 1 : 0 };
	} finally {
		removeSignals();
		release();
		restoreOutput();
		client.kill();
	}
}

interface SignalShutdown {
	runtime: AgentSessionRuntime;
	client: TerminalClient;
	exited: Promise<number | null>;
	/** Absent when the signal came before the handshake: nothing was bound. */
	bridge: Bridge | undefined;
	signal: NodeJS.Signals;
	code: number;
	graceMs: number;
	exit: (code: number) => void;
}

/**
 * A termination signal (`rpc-mode.ts`): stop the client and wait for it to restore the terminal, cancel the dialogs,
 * dispose, drain, exit with the signal's code. A hung dispose cannot outlive the deadline.
 */
async function shutdownOnSignal({ runtime, client, exited, bridge, signal, code, graceMs, exit }: SignalShutdown) {
	armShutdownDeadline(code, undefined, exit as (code?: number) => never);
	client.kill("SIGTERM");
	bridge?.close();
	let status = code;
	try {
		const stopped = await stopClient(client, exited, graceMs);
		// After SIGHUP the terminal is gone; there is nothing to restore.
		if (signal !== "SIGHUP") restoreTerminalAfter(stopped);
		await runtime.dispose();
	} catch (error) {
		process.stderr.write(`octocode: session cleanup failed: ${errorMessage(error)}\n`);
		status ||= 1;
	}
	try {
		await drainDbWriters();
	} finally {
		exit(status);
	}
}
