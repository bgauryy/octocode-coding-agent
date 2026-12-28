/**
 * The Rust terminal client's host (`crates/octocode-tui/WIRE.md` §3). The client started this process and owns the
 * terminal; its channel is fd 3. After its `hello` this sends `host.meta` and `host.commands`, binds the features in
 * `terminal-client` mode, opens the application connection with the terminal's origin and sends the startup inputs. It
 * answers the client's frames until the channel closes, then disposes the runtime. When the host's own startup fails,
 * it hands the same runtime back to the caller (which reports the reason and exits) with the features torn down as a
 * reload does. On every path the channel is closed, the open dialogs closed and the runtime's hooks put back before
 * this returns.
 */

import { join } from "node:path";
import { primeTmuxCaches } from "@octocodeai/octocode-common/multiplexer";
import type { TerminalHello } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { drainDbWriters } from "../../storage/database.ts";
import { getAgentDir } from "../../config.ts";
import { STALL_LOG, watchMainThread } from "../../utils/stall-guard.ts";
import { FrameDispatcher } from "./dispatch.ts";
import type { InteractiveModeOptions } from "./host/types.ts";
import { formatResumeCommand } from "./host/helpers.ts";
import { handleTerminationSignals } from "../termination-signals.ts";
import { openProvidersWithoutModel } from "./accounts.ts";
import { Bridge } from "./bridge.ts";
import { shutdownOnSignal } from "./client-shutdown.ts";
import { BoundaryRecovery } from "../../core/boundary-recovery.ts";
import { installProcessRecovery } from "./process-recovery.ts";
import { captureClientOutput } from "./console.ts";
import { answerFrame } from "./requests.ts";
import { sendStartupInputs, type StartupInputs, type StartupProgress, unsentInputs } from "./startup-inputs.ts";
import { startupEnded, submitState } from "./submit.ts";
import { hostClient, type TerminalClient } from "./transport.ts";
import { askFolderTrust } from "./trust.ts";

export type { StartupInputs } from "./startup-inputs.ts";

/**
 * The startup inputs (sent once after the snapshot) and the folder-trust asker with a way
 * to ask (`folderTrustAsker(() => appMode, prompt)`).
 */
export interface RustTuiOptions
	extends StartupInputs, Pick<InteractiveModeOptions, "createFolderTrustAsker" | "verbose"> {
	/** The client's channel; the process's host channel by default (tests bring their own). */
	client?: TerminalClient;
	/** Where console output goes while the client runs; the agent folder's console log by default. */
	consoleLogFile?: string;
	/** Ends the process after a termination signal; `process.exit` by default. */
	exit?: (code: number) => void;
}

export type RustTuiOutcome =
	/** The client ended the session; the runtime is disposed and the resume hint printed. */
	| { kind: "exited"; code: number }
	/**
	 * The caller reports `reason` and exits; the runtime is handed back with `inputs`. `started` says whether the client got as far as the
	 * handshake: then the features were torn down, and `inputs` holds only what the client never got to (a startup
	 * prompt is never sent twice).
	 */
	| { kind: "fallback"; reason: string; started: boolean; inputs: StartupInputs };

/** Thrown from the reload's last step: the fresh runner stays unstarted, so the caller's rebinding starts it once. */
class UnstartedRunner extends Error {}

/**
 * Tears the features down as a reload does (`session_shutdown`, a fresh runner) but stops before the reloaded features
 * start, so a later `bindFeatures` emits the one `session_start` the fresh runner gets.
 */
async function releaseFeatures(session: AgentSession): Promise<void> {
	// Replacing the tools under a running reply is unsafe, and nobody can see it now.
	if (session.isStreaming) await session.abort();
	try {
		await session.reload({
			beforeSessionStart: () => {
				throw new UnstartedRunner("The caller starts the reloaded features");
			},
		});
	} catch (error) {
		if (!(error instanceof UnstartedRunner)) throw error;
	}
}

/** What went wrong in the bridge while the client held the screen, said once the screen is free again. */
function reportFaults(bridge: Bridge): void {
	for (const fault of bridge.faults) process.stderr.write(`octocode: terminal bridge: ${fault.message}\n`);
}

export async function runRustTuiMode(runtime: AgentSessionRuntime, options: RustTuiOptions): Promise<RustTuiOutcome> {
	// A host whose main thread blocks cannot answer the client or stop its children: the watch records the stall and
	// ends the session. It stops with this mode, so a caller that rebinds brings its own.
	const stopWatch = watchMainThread({ notePath: join(getAgentDir(), STALL_LOG) });
	try {
		return await serveRustTui(runtime, options);
	} finally {
		stopWatch();
	}
}

async function serveRustTui(runtime: AgentSessionRuntime, options: RustTuiOptions): Promise<RustTuiOutcome> {
	const exit = options.exit ?? ((code: number) => process.exit(code));
	const client = options.client ?? hostClient();
	if (!client) {
		return {
			kind: "fallback",
			reason: "The terminal UI did not start this process: start octocode, not the bundle, to get the terminal UI.",
			started: false,
			inputs: unsentInputs(options, { notices: false, prompts: 0 }),
		};
	}
	let running = true;
	const exited = client.exited.then((code) => {
		running = false;
		return code;
	});
	// From here on, until the channel closes, the screen is the client's: console and stderr output go to the console
	// log, not to the pipe the launcher prints after the terminal is restored.
	const restoreOutput = captureClientOutput(() => running, options.consoleLogFile);

	let bridge: Bridge | undefined;
	// Before the bridge exists the recovery only logs; the bridge's own shows notices and goes quiet once it closes.
	const hostRecovery = new BoundaryRecovery({ cwd: runtime.cwd });
	const removeProcessRecovery = installProcessRecovery({
		recovery: () => bridge?.recovery ?? hostRecovery,
		cwd: runtime.cwd,
		exit,
	});
	let release = () => {};
	let signalled: Promise<void> | undefined;
	const removeSignals = handleTerminationSignals((_signal, code) => {
		// A second signal while the first shutdown waits ends the process at once, as in RPC mode.
		if (signalled) return exit(code);
		signalled = shutdownOnSignal({ runtime, client, bridge, code, exit });
	});
	try {
		// Prime tmux client/passthrough caches in parallel with `client.hello` so `greet()` has them on the first `host.meta`.
		const tmuxPrimed = primeTmuxCaches();
		let hello: TerminalHello;
		try {
			hello = await client.hello;
		} catch (error) {
			if (signalled) {
				await signalled;
				return { kind: "exited", code: 1 };
			}
			return {
				kind: "fallback",
				reason: `The Rust terminal UI did not start: ${errorMessage(error)}`,
				started: false,
				inputs: unsentInputs(options, { notices: false, prompts: 0 }),
			};
		}
		await Promise.race([tmuxPrimed, new Promise<void>((resolve) => setTimeout(resolve, 150).unref())]);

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
		const incoming = new FrameDispatcher({
			handle: async (frame) => {
				if (frame.type !== "ui.response" && frame.type !== "ui.hold") {
					await ready.promise;
					if (live.closed) return;
				}
				await answerFrame(live, frame, state);
			},
			send: (frame) => live.send(frame),
			closed: () => live.closed,
			track: (task) => live.run(() => task),
			overloaded: (error) => {
				live.fault(error);
				client.kill();
			},
		});
		live.run(async () => {
			try {
				for await (const frame of client.frames) {
					void incoming.dispatch(frame);
				}
			} finally {
				// Nothing answers a dialog from here on: one a starting feature waits for closes with its default.
				live.pendingDialogs.cancelAll();
				served.resolve();
			}
		});
		// The host's own startup failing after the handshake leaves a client holding the screen: its channel is closed,
		// and the caller gets the runtime back with the failure as its reason.
		let startFailure: string | undefined;
		try {
			live.greet();
			await live.bind();
			// A theme the features brought may be the one the setting names.
			live.refreshTheme();
			input.follow(runtime.session);
			hooked = true;
			// The outgoing session's queue would be discarded with it: it is carried.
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
			// No usable model (a fresh install): the provider page opens by itself, at start.
			if (!runtime.session.model)
				live.run(async () => {
					await snapshotSent;
					await openProvidersWithoutModel(live);
				});
		} catch (error) {
			startFailure = `The Rust terminal UI did not start: ${errorMessage(error)}`;
			client.kill();
		}
		// The session ends when the channel closes: the client quit, or its terminal went away.
		await (startFailure !== undefined ? exited : Promise.race([exited, served.promise]));
		// Open dialogs close with their defaults; nothing reaches the client from here on.
		release();
		// The signal's shutdown disposes the runtime and exits the process with the signal's code.
		if (signalled) {
			await signalled;
			return { kind: "exited", code: 1 };
		}
		if (startFailure !== undefined) {
			// A failed start: open dialogs closed above; the startup inputs already sent are not sent again.
			await releaseFeatures(runtime.session);
			await live.settle(2000);
			reportFaults(live);
			return { kind: "fallback", reason: startFailure, started: true, inputs: unsentInputs(options, progress) };
		}
		await runtime.dispose();
		await live.settle(2000);
		const resume = formatResumeCommand(runtime.session.sessionManager);
		if (resume) process.stdout.write(`To resume this session: ${resume}\n`);
		await drainDbWriters();
		reportFaults(live);
		// The launcher owns the exit code the user sees: this host ends cleanly once the client has gone.
		return { kind: "exited", code: 0 };
	} finally {
		removeSignals();
		release();
		hostRecovery.dispose();
		removeProcessRecovery();
		restoreOutput();
		client.kill();
	}
}
