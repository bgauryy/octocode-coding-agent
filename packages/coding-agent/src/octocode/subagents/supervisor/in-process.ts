import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { SessionUI } from "../../../core/features/index.ts";
import { NO_DIAGNOSTICS } from "../process/conclusion.ts";
import type { SubagentOutcome } from "../process/outcome.ts";
import { requestUi } from "../run-host/relay-ui.ts";
import { outsideRunEnv } from "../run-host/outside-run.ts";
import type { HeadlessPorts } from "../run-host/session.ts";
import type { ChildCommands, ChildEvent, ChildEventSource } from "./ports.ts";
import { ChildSupervisor, type SupervisedRun } from "./supervisor.ts";

/** The part of an `AgentSession` the supervisor drives: its events in, `prompt`, `steer`, `followUp` and `abort` out. */
type SupervisedSession = Pick<AgentSession, "subscribe" | "prompt" | "steer" | "followUp" | "abort" | "settled"> & {
	agent: Pick<AgentSession["agent"], "nextToolChoice">;
};

/** What a supervised session run is made of, besides the session. */
interface SessionSupervision {
	run: SupervisedRun;
	/** The soft request limit and the requests the session's saved conversation already holds. */
	history: { limit: number; requests: number };
	/** Where the run's reports and saved notices are written. */
	outputDir: string | undefined;
	/** The secret the child's permission module signs its headers with; empty when it holds none. */
	nonce: string;
	/**
	 * Ends the session as the product ends one, which makes it say its last word (`session_shutdown`: what it read, its
	 * audit rollup). A process child says it before its pipe closes; here the relay hears it only while the run is
	 * concluding, so the outcome waits for it, for at most `finishWaitMs`. A failure or a hang loses nothing but that last word:
	 * a child never heard from stays untrusted.
	 */
	finish?: () => Promise<void>;
	/** How long the outcome waits for `finish`. Default: `FINISH_WAIT_MS`. */
	finishWaitMs?: number;
}

/** The longest the outcome waits for the session's last word. */
const FINISH_WAIT_MS = 10_000;

/** Resolves when `work` settles or after `ms`, never rejecting; the timer is cleared either way. */
async function settleWithin(work: Promise<void>, ms: number, failed: (error: unknown) => void): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			work,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
			}),
		]);
	} catch (error) {
		failed(error);
	} finally {
		clearTimeout(timer);
		work.catch(() => {});
	}
}

/**
 * The in-process transport of a child supervisor: a child `AgentSession` built in this process instead of a process
 * reading and writing RPC lines. Build the session with `ui` (its dialogs become `extension_ui_request` events the
 * supervisor's relay answers, as a process child's do) and run it through `supervise`.
 */
export interface SessionTransport {
	/** The child's UI: pass it to the session when it is built. */
	readonly ui: SessionUI;
	/**
	 * Runs `session` to its report under the supervisor: sends the task, reports progress, steers and grants through the
	 * request budget, aborts the session when `run.signal` aborts or the watchdog stops it, and resolves with the outcome
	 * once the run settled. The session itself stays the caller's to dispose.
	 */
	supervise(session: SupervisedSession, options: SessionSupervision): Promise<SubagentOutcome>;
}

/** An event source the transport pushes the session's events and its dialogs' requests into. */
class SessionEvents implements ChildEventSource {
	private readonly listeners = new Set<(event: ChildEvent) => void>();

	subscribe(listener: (event: ChildEvent) => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	/** Delivered as the parent's own code, outside the child's environment scope. */
	emit(event: object): void {
		outsideRunEnv(() => {
			for (const listener of this.listeners) listener(event as ChildEvent);
		});
	}
}

export function sessionTransport(ports: Pick<HeadlessPorts, "createUi">): SessionTransport {
	const events = new SessionEvents();
	const dialogs = requestUi(ports, (request) => events.emit(request));
	return {
		ui: dialogs.ui,
		supervise: (session, options) =>
			new Promise<SubagentOutcome>((resolve, reject) => {
				const { run } = options;
				if (run.signal?.aborted) return reject(new Error("Subagent cancelled"));
				let concluded = false;
				// A command that failed is the run's failure, unless the run was stopped meanwhile.
				const failed = (error: unknown) => {
					if (!concluded && !run.signal?.aborted)
						supervisor.fail(error instanceof Error ? error : new Error(String(error)));
				};
				const commands: ChildCommands = {
					prompt: (message) => {
						session
							.prompt(message, { source: "rpc" })
							.catch((error: unknown) => failed(new Error(`Subagent rejected its task: ${errorMessage(error)}`)));
						return true;
					},
					steer: (message, steering) => {
						if (steering?.toolChoice) session.agent.nextToolChoice = steering.toolChoice;
						session.steer(message, undefined, { source: "rpc" }).catch(failed);
						return true;
					},
					followUp: (message) => {
						session.followUp(message, undefined, { source: "rpc" }).catch(failed);
						return true;
					},
					abort: () => {
						session.abort().catch(failed);
						return true;
					},
					answerUi: dialogs.answer,
				};
				const unsubscribe = session.subscribe((event) => events.emit(event));
				const conclude = () => {
					if (concluded) return;
					concluded = true;
					unsubscribe();
					supervisor.teardown();
					dialogs.cancelAll();
					// The outcome is decided now, on what the run settled with: a cancel during the shutdown changes none of it.
					const end = supervisor.conclude(0, null, NO_DIAGNOSTICS);
					// The relay stays open for the session's last word (`SessionSupervision.finish`).
					void settleWithin(options.finish?.() ?? Promise.resolve(), options.finishWaitMs ?? FINISH_WAIT_MS, (error) =>
						process.stderr.write(
							`octocode: subagent ${run.identity.id} did not shut down cleanly: ${errorMessage(error)}\n`,
						),
					).then(() => {
						stopListening();
						if ("reject" in end) reject(end.reject);
						else resolve(end.resolve);
					});
				};
				const supervisor = new ChildSupervisor({
					...options,
					commands,
					// The session stops its own run, and what the run left behind (a compaction, queued mail) is done before the outcome.
					stop: () =>
						void session
							.abort()
							.then(() => session.settled(), failed)
							.then(conclude, conclude),
					leave: () => void session.settled().then(conclude, conclude),
				});
				supervisor.start();
				const stopListening = supervisor.listen(events);
				supervisor.attachSignal();
				supervisor.sendTask();
			}),
	};
}
