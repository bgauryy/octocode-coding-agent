import { type ChildEffect, type ChildState, newChildState, reduceEvent, type WatchdogLimits } from "../events.ts";
import { RequestBudget } from "../budget.ts";
import { idleWaitReporter } from "../idle-wait.ts";
import { heartbeatDue, INTERRUPT_FOLLOW_UP_MS } from "../liveness.ts";
import { ChildRelay } from "../relay.ts";
import { ReportTracker } from "../report.ts";
import { hint } from "../process/caller-hint.ts";
import { concludeRun, type ExitDiagnostics } from "../process/conclusion.ts";
import { USER_STOP, WATCHDOG, type SubagentOutcome } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { savedNotices } from "../process/stderr.ts";
import { ChildWatchdog } from "../process/watchdog.ts";
import type { ChildCommands, ChildEvent, ChildEventSource } from "./ports.ts";

/** What the supervisor reads of a run: its task, identity, the parent it reports to and the hooks it calls. */
export type SupervisedRun = Pick<
	ChildRun,
	"task" | "identity" | "signal" | "onProgress" | "host" | "limits" | "ready" | "settled" | "working" | "workingChanged"
>;

export interface SupervisorOptions {
	run: SupervisedRun;
	commands: ChildCommands;
	/** The soft request limit of the run and the requests its saved conversation already holds. */
	history: { limit: number; requests: number };
	/** Where the run's reports and saved notices are written. */
	outputDir: string | undefined;
	/** The secret the child signs permission headers with; empty when it holds none. */
	nonce: string;
	/**
	 * Stops the child for good (an abort, a stall, a spent budget, a broken stream). `byUser`: the user asked, so the
	 * transport may free the child sooner. May be called more than once; the transport stops once.
	 */
	stop(byUser: boolean): void;
	/** The run settled and its report is known: the child has nothing left to do and is told to leave. */
	leave(): void;
	/** The task was sent. */
	prompted?: () => void;
}

/**
 * Watches one child run and drives everything the parent knows about it, whatever carries the child's events and
 * commands (`ports.ts`): progress and activity (`reduceEvent`), the request budget (`RequestBudget`: the soft-limit
 * steer, the ask, the grant, the final request without tools, the resume note), the report (`ReportTracker`), the
 * permission relay (`ChildRelay`), the watchdog, an interrupt's held message, and the outcome (`concludeRun`). The
 * transport feeds `event`, performs `stop` and `leave`, and calls `conclude` once the child is over.
 */
export class ChildSupervisor {
	readonly state: ChildState = newChildState();
	readonly report: ReportTracker;
	readonly budget: RequestBudget;
	readonly relay: ChildRelay;
	readonly watchdog: ChildWatchdog;
	/** Resolves when the run settled for good: its report is known, though the child may still be exiting. */
	readonly settledEvent: Promise<void>;
	/** Why the run failed on this side: a stream that broke its contract, or a start that threw. */
	streamFailure: Error | undefined;
	private readonly options: SupervisorOptions;
	private readonly run: SupervisedRun;
	private readonly limits: WatchdogLimits;
	/** The child's last run settled aborted without anyone here asking (cleared when an interrupt's run starts). */
	private cancelled = false;
	/** When the child began waiting for the user's answer: it is not hung, however long the user takes. */
	private waitingSince = 0;
	/** The child ended or never started; a stop was asked for. Either ends the child's work (`working`). */
	private gone = false;
	private stopped = false;
	private settledHere = false;
	private concludedHere = false;
	/** `teardown` ran: the task is no longer sent. */
	private finished = false;
	private followUpTimer: NodeJS.Timeout | undefined;
	private resolveSettled: (() => void) | undefined;

	constructor(options: SupervisorOptions) {
		this.options = options;
		this.run = options.run;
		const { run, commands, history } = options;
		const { identity, host } = run;
		this.limits = run.limits ?? WATCHDOG;
		this.report = new ReportTracker(options.outputDir, identity.resultContract);
		this.settledEvent = new Promise<void>((resolve) => {
			this.resolveSettled = resolve;
		});
		const abort = () => this.abort();
		// The request budget: one steer at the soft limit; at the hard limit one last request without tools, then stop (0: off).
		this.budget = new RequestBudget(history.limit, (message) => void commands.steer(message), abort, history.requests, {
			final: (message) => {
				host?.budgets?.remove(identity.id, this.budget);
				void commands.steer(message, { toolChoice: "none" });
			},
			// A foreground child's parent is inside this call, and one without the team has no parent to write to.
			canAsk: Boolean(identity.parentId) && !identity.parentWaits,
			resumeIsGrant: identity.peerResumed !== true,
		});
		host?.budgets?.add(identity.id, this.budget, () => this.state.usage.cost.total);
		this.relay = new ChildRelay(identity, host, {
			nonce: options.nonce,
			send: (response) => commands.answerUi(response),
			onWaiting: (waiting) => {
				const now = Date.now();
				if (waiting) {
					this.waitingSince = now;
					hint(run.workingChanged);
				} else {
					this.watchdog.waited(now - this.waitingSince, now);
					this.stamp(now);
				}
				host?.awaitingApproval?.(identity.id, waiting);
				this.progress({ usage: this.state.usage, waiting });
			},
		});
		const reportIdle = idleWaitReporter(host?.idleWait && ((text) => host.idleWait?.(identity.id, text)));
		this.watchdog = new ChildWatchdog(
			this.state,
			this.limits,
			() => Boolean(this.streamFailure) || this.relay.open > 0,
			abort,
			(now, resumed) => {
				reportIdle(this.state);
				if (resumed ? this.state.running : heartbeatDue(this.state, now, this.relay.open > 0)) this.stamp(now);
			},
		);
	}

	/** Starts the watchdog and tells the caller how to ask whether the child still works toward its answer. */
	start(): void {
		this.watchdog.start();
		hint(this.run.working && (() => this.run.working?.(this.working)));
	}

	/** Reads the child's events from `source`; returns what stops reading. */
	listen(source: ChildEventSource): () => void {
		return source.subscribe((event) => this.event(event));
	}

	/** Stops the run when the caller's signal aborts, also when it already did. Call after what `stop` needs exists. */
	attachSignal(): void {
		const { signal } = this.run;
		signal?.addEventListener("abort", this.onAbort, { once: true });
		if (signal?.aborted) this.abort();
	}

	/** Sends the task once the run may start (`ready`: the child boots at once, its task waits for its turn). */
	sendTask(): void {
		if (this.streamFailure) return;
		const { signal, task, ready } = this.run;
		void this.watchdog.hold((ready ?? (() => Promise.resolve()))()).then(
			() => {
				if (this.gone || this.stopped || this.finished) return;
				if (this.streamFailure || signal?.aborted) return;
				this.stamp(Date.now());
				if (this.options.commands.prompt(this.budget.prompt(task))) this.options.prompted?.();
			},
			() => undefined,
		);
	}

	/** Output arrived from the child (any byte): the watchdog counts it as activity. */
	touch(): void {
		this.watchdog.activeAt = Date.now();
	}

	/** Applies one event of the child: updates the state and performs what the event asks for, in order. */
	event(event: ChildEvent): void {
		this.touch();
		const before = this.state.progressAt;
		for (const effect of reduceEvent(this.state, event, this.limits, Date.now())) this.perform(effect);
		if (this.state.progressAt !== before) this.stamp(this.state.progressAt);
	}

	/** The stream broke its contract, or the start threw: the run fails with `error` and the child is stopped. */
	fail(error: Error): void {
		this.streamFailure = error;
		this.abort();
	}

	/** The child ended or never started. */
	markGone(): void {
		this.gone = true;
	}

	/** Whether the child still works toward its answer may have turned false. */
	changed(): void {
		hint(this.run.workingChanged);
	}

	/** The stop, once per call: the budget leaves the parent's list, open dialogs close, the transport stops the child. */
	abort(): void {
		const { identity, host, signal } = this.run;
		this.stopped = true;
		this.changed();
		host?.budgets?.remove(identity.id, this.budget);
		this.relay.cancelAll();
		this.options.stop(signal?.reason === USER_STOP);
	}

	/**
	 * Whether the child still works toward its answer (sibling reports may wait for it, `report-groups.ts`); once it
	 * settled, whether its report is still on its way.
	 */
	readonly working = (): boolean =>
		this.settledHere
			? !this.concludedHere && !this.streamFailure && !this.watchdog.stalled
			: !this.gone && !this.stopped && !this.streamFailure && !this.watchdog.stalled && this.relay.open === 0;

	/** The run is over for the transport: the budget, the dialogs, the watchdog, the signal and the interrupt wait end. */
	teardown(): void {
		this.finished = true;
		clearTimeout(this.followUpTimer);
		this.run.host?.budgets?.remove(this.run.identity.id, this.budget);
		this.relay.cancelAll();
		this.watchdog.stop();
		this.run.signal?.removeEventListener("abort", this.onAbort);
	}

	/** The outcome of the run, once the child is over: what to return, or the failure to throw. `code`: how the child ended. */
	conclude(
		code: number | null,
		exitSignal: NodeJS.Signals | null,
		stderr: ExitDiagnostics,
	): { reject: Error } | { resolve: SubagentOutcome } {
		const { identity, signal } = this.run;
		this.relay.end();
		const saved = savedNotices(this.state, this.options.outputDir);
		if (saved) this.progress({ usage: this.state.usage, notices: saved });
		// A rate limit it met is already its provider's cool-down (recorded by the child's own request), which holds
		// sibling starts (`rate-gate.ts`): the child's final failure adds no pause of its own.
		const end = concludeRun({
			report: this.report.result(),
			code,
			exitSignal,
			streamFailure: this.streamFailure,
			stalled: this.watchdog.stalled,
			aborted: signal?.aborted === true,
			cancelled: this.cancelled,
			budget: this.budget,
			identity,
			state: this.state,
			stderr,
		});
		this.concludedHere = true;
		return end;
	}

	private readonly onAbort = () => this.abort();

	/** The row's "last progress": a model or tool event, the end of a wait for the user, or a heartbeat inside declared long work. A stdout byte is none. */
	private stamp(at: number): void {
		this.run.host?.output?.(this.run.identity.id, at);
	}

	/** Progress is display only: a failure there (a screenshot write, a stale render) must not throw out of the event handler. */
	private progress(update: Parameters<SupervisedRun["onProgress"]>[0]): void {
		try {
			this.run.onProgress(update);
		} catch {
			// Keep the run going; the final answer does not depend on it.
		}
	}

	/** The run settled for good: its report is known, though the child still exits and is cleaned up. */
	private onSettled(): void {
		this.settledHere = true;
		this.resolveSettled?.();
		hint(this.run.settled);
	}

	/** Nothing here asked for the stop: no abort, no broken stream, no spent budget. */
	private unrequested(): boolean {
		return !this.run.signal?.aborted && !this.streamFailure && this.budget.stopped === undefined;
	}

	private perform(effect: ChildEffect): void {
		const { commands } = this.options;
		const leave = () => this.options.leave();
		const { state, report, budget } = this;
		switch (effect.kind) {
			case "progress":
				return this.progress(effect.update);
			case "ui":
				return this.relay.handle(effect.event);
			case "rejected":
				return this.fail(new Error(effect.message));
			case "close":
				return leave();
			case "settled":
				// Octocode can abort after a normal reply or between tools without an aborted assistant message.
				// A watchdog stopping shutdown after an answer still preserves that completed report.
				this.cancelled = effect.aborted && !this.watchdog.stalled;
				clearTimeout(this.followUpTimer);
				// An abort nobody here asked for may be a team interrupt: the child's held message starts its next run right
				// after this settle, and a closed child would end that run. It leaves only if no run starts within the grace.
				if (this.cancelled && this.unrequested()) {
					this.followUpTimer = setTimeout(() => {
						if (state.running) this.cancelled = false;
						else {
							this.onSettled();
							leave();
						}
					}, INTERRUPT_FOLLOW_UP_MS);
					return;
				}
				// A report that names no outcome: the child is asked for the word once and leaves after that answer.
				if (!effect.aborted && this.unrequested())
					if (report.lacksOutcome && commands.prompt(report.askOutcome())) return;
				this.run.host?.budgets?.remove(this.run.identity.id, budget);
				this.onSettled();
				return leave();
			case "incoming":
				return report.incoming(effect.role, effect.job, effect.quiet, effect.reminder);
			case "answer":
				return report.answer(effect.text, effect.stopReason, effect.errorMessage, effect.waiting, effect.reminder);
			case "request":
				return budget.onReply(effect.count, effect.continues);
			case "responding":
				return this.progress({ usage: state.usage, responding: true });
		}
	}
}
