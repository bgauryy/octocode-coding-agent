/** Automatic retry of failed agent responses, and the retry callbacks summaries share. */

import type { AgentEvent } from "@octocodeai/octocode-agent-core";
import {
	decideRetry,
	describeRetryOutcome,
	isMachineOffline,
	isNetworkFailureText,
	offlineFailure,
	type RetrySeries,
} from "@octocodeai/octocode-ai";
import {
	type AssistantMessage,
	isContextOverflow,
	isRetryableAssistantError,
	type Model,
	type RetryCallbacks,
} from "@octocodeai/octocode-ai/compat";
import { createAbortError, sleepUnlessAborted } from "@octocodeai/octocode-ai/utils/abort";
import type { CustomMessage } from "../messages.ts";
import { formatDuration } from "../../utils/duration.ts";
import { committedBy } from "./replay-safety.ts";
import { RETRY_CANCELLED_ENTRY } from "./types.ts";
import type { SessionInternals } from "./host.ts";
import type { AgentSessionEvent } from "./types.ts";

/** `customType` of the hidden note that tells the model the network was down. */
export const NETWORK_OUTAGE_MESSAGE_TYPE = "network_outage";

function clockTime(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * How an outage ended: the request went through, the user cancelled, the outage limit ran out, the run ended before a
 * retried request answered, or the network came back to a different failure.
 */
export type OutageEnd = "resumed" | "cancelled" | "gave_up" | "ended" | "network_back";

const OUTAGE_END_TEXT: Record<OutageEnd, (retries: string) => string> = {
	resumed: (retries) => `The network is back after ${retries}; this request resumes the turn.`,
	cancelled: (retries) => `The user cancelled the retry after ${retries}.`,
	gave_up: (retries) => `Retrying stopped at the configured outage limit after ${retries}; the request failed.`,
	ended: (retries) => `The run ended after ${retries} without a reply to the retried request.`,
	network_back: (retries) =>
		`The network is back after ${retries}; the request now fails for another reason and is retried as usual.`,
};

/** What the model learns after an outage: how long it lasted, how it ended, and that the world moved on meanwhile. */
function networkOutageNote(since: number, until: number, attempts: number, end: OutageEnd): string {
	const lasted = formatDuration(until - since);
	const retries = `${attempts} ${attempts === 1 ? "retry" : "retries"}`;
	return `[Network was unavailable for ${lasted} (${clockTime(since)}–${clockTime(until)}). ${OUTAGE_END_TEXT[end](retries)} Time-dependent state (servers, CI, background jobs, peers) may have changed meanwhile.]`;
}

/**
 * A failure as the retry lines show it: `<provider>/<model>: <error>`, and for a request that never reached its endpoint
 * `<provider>/<model> at <host>: <error>`, so a retry against a custom endpoint says what failed and where. Only these
 * lines change: the message keeps its own text, which retry classification reads.
 */
export function retryFailureText(message: AssistantMessage, baseUrl: string | undefined): string {
	const text = message.errorMessage || "Unknown error";
	const subject = `${message.provider}/${message.model}`;
	if (text.includes(subject)) return text;
	const host = baseUrl && isNetworkFailureText(text) && URL.canParse(baseUrl) ? new URL(baseUrl).host : "";
	return `${subject}${host ? ` at ${host}` : ""}: ${text}`;
}

/** What `prepare` decided for a retryable failure: retry it, let it stand, or stop because the wait was cancelled. */
export type RetryDecision = "retry" | "no_retry" | "cancelled";

/** Jitter for a decision whose delay is not used: whether a retry runs does not depend on it. */
const noJitter = (): number => 0;

export interface RetryHost extends Pick<SessionInternals, "session" | "run" | "emit"> {
	modelForMessage(message: AssistantMessage): Model<any> | undefined;
	omitRecoveryAttempt(message: AssistantMessage): string | undefined;
	/** Adds a context-only message the model reads on its next request. */
	deliverContextNote(message: CustomMessage): void;
}

/**
 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
 * stream drop no longer fails the whole operation. `source` carries the context
 * the TUI needs to render the retry and recreate the underlying indicator.
 */
export function summarizationRetryCallbacks(
	emit: (event: AgentSessionEvent) => void,
	source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
): RetryCallbacks {
	return {
		onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage, offlineSince) => {
			emit({
				type: "summarization_retry_scheduled",
				attempt,
				maxAttempts,
				delayMs,
				errorMessage,
				...(offlineSince === undefined ? {} : { offlineSince }),
			});
		},
		onRetryAttemptStart: () => {
			emit({
				type: "summarization_retry_attempt_start",
				...source,
			});
		},
		onRetryFinished: () => {
			emit({ type: "summarization_retry_finished" });
		},
	};
}

export class SessionRetry {
	private _abortController: AbortController | undefined = undefined;
	/** Current retry attempt (0 if not retrying) */
	attempt = 0;
	/** When the failure that started this run of retries happened; cleared by a success, a final failure or a cancellation. */
	private _firstFailureAt: number | undefined = undefined;
	/** When the first request of this run of retries began (its message timestamp), so the final error can name the whole stall. */
	private _firstRequestAt: number | undefined = undefined;
	/** When the machine was first found offline in this series, while it still is. */
	private _offlineSince: number | undefined = undefined;
	/** Retries spent while offline, for the outage note. */
	private _offlineAttempts = 0;
	/** Length of the outage this series ended, for its end event. */
	private _outageMs: number | undefined = undefined;

	private readonly host: RetryHost;

	constructor(host: RetryHost) {
		this.host = host;
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._abortController !== undefined;
	}

	/** `message`'s failure as the retry lines name it (`retryFailureText`), for the run's final report. */
	failureText(message: AssistantMessage): string {
		return retryFailureText(message, this.host.modelForMessage(message)?.baseUrl);
	}

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		const contextWindow = (this.host.modelForMessage(message) ?? this.host.session.model)?.contextWindow ?? 0;
		if (isContextOverflow(message, contextWindow)) return false;
		return isRetryableAssistantError(message);
	}

	/** A retryable failure whose request committed no shown text and ran no tool, so sending it again repeats nothing. */
	mayReplay(message: AssistantMessage): boolean {
		return this.isRetryableError(message) && committedBy(this.host.run.attempt, message) === undefined;
	}

	willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this.host.run.agentRunAbortRequested) return false;
		const settings = this.host.session.settingsManager.getRetrySettings();
		if (!settings.enabled) return false;

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				// An outage under way keeps retrying past the attempt cap; `prepare` asks the network again.
				const series = this.series(message);
				const offline =
					this._offlineSince !== undefined &&
					decideRetry(settings, message, { ...series, offlineMs: Date.now() - this._offlineSince }, noJitter).action ===
						"retry";
				return (
					(offline || decideRetry(settings, message, series, noJitter).action === "retry") && this.mayReplay(message)
				);
			}
		}
		return false;
	}

	/**
	 * A retryable failure whose provider asks for a wait past `retry.maxAgentDelayMs` is final at once: no retry goes out
	 * before the provider's time and none waits past the cap. Its error says so before features, views or the transcript
	 * read it (the assistant's `message_end`).
	 */
	noteRetryAfterBeyondCap(message: AssistantMessage): void {
		const settings = this.host.session.settingsManager.getRetrySettings();
		if (!settings.enabled || message.stopReason !== "error" || !this.isRetryableError(message)) return;
		const plan = decideRetry(settings, message, this.series(message), noJitter);
		const note = plan.action === "stop" && plan.reason === "beyond-cap" ? plan.note : undefined;
		if (note && !message.errorMessage?.includes(note))
			message.errorMessage = `${message.errorMessage || "Unknown error"}\n${note}`;
	}

	/** The series so far, with `message` the failure its next retry would answer. */
	private series(message: AssistantMessage): RetrySeries {
		return {
			attempt: this.attempt + 1,
			elapsedMs: this.sinceFirstFailureMs(),
			sinceRequestStartMs: this.sinceFirstRequestMs(message),
		};
	}

	/** Wall-clock time since the first failure, so a request that stalls before failing spends the window as a sleep does. */
	private sinceFirstFailureMs(): number {
		return this._firstFailureAt === undefined ? 0 : Date.now() - this._firstFailureAt;
	}

	/** Wall-clock time since the first request of this series began, including the failing request just ended. */
	private sinceFirstRequestMs(failed: AssistantMessage): number {
		return Date.now() - (this._firstRequestAt ?? failed.timestamp ?? Date.now());
	}

	private resetAttempts(): void {
		this.attempt = 0;
		this._firstFailureAt = undefined;
		this._firstRequestAt = undefined;
		this._outageMs = undefined;
	}

	/**
	 * Ends an outage: tells the model how long it lasted (a context-only note, never shown) and returns its length for the
	 * end event. An outage that already ended returns its length again; nothing when the machine was not offline.
	 */
	private endOutage(end: OutageEnd): number | undefined {
		const since = this._offlineSince;
		if (since === undefined) return this._outageMs;
		const until = Date.now();
		const attempts = this._offlineAttempts;
		this._offlineSince = undefined;
		this._offlineAttempts = 0;
		this.host.deliverContextNote({
			role: "custom",
			customType: NETWORK_OUTAGE_MESSAGE_TYPE,
			content: networkOutageNote(since, until, attempts, end),
			display: false,
			details: { since, until, attempts, end },
			timestamp: until,
		});
		this._outageMs = until - since;
		return this._outageMs;
	}

	/** Reset the retry counter on a response that did not fail. */
	finishSucceeded(): void {
		const offlineMs = this.endOutage("resumed");
		this.host.emit({
			type: "auto_retry_end",
			success: true,
			attempt: this.attempt,
			...(offlineMs === undefined ? {} : { offlineMs }),
		});
		this.resetAttempts();
	}

	/** Report the final failure of a retried response. */
	finishFailed(message: AssistantMessage): void {
		const offlineMs = this.endOutage("gave_up");
		this.host.emit({
			type: "auto_retry_end",
			success: false,
			attempt: this.attempt,
			finalError: describeRetryOutcome(
				retryFailureText(message, this.host.modelForMessage(message)?.baseUrl),
				this.attempt + 1,
				this.sinceFirstRequestMs(message),
			),
			...(offlineMs === undefined ? {} : { offlineMs }),
		});
		this.resetAttempts();
	}

	/** Close a retry series the user cancelled after its retry request already started. */
	finishCancelled(): void {
		this.finishOpen("cancelled", "Retry cancelled");
	}

	/**
	 * Close a series no reply closed when its run settles: preparing the retry failed, or the retried turn stopped before
	 * its request. Otherwise the next run's first failure would be measured from this series' first failure.
	 */
	finishUnresolved(reason: string | undefined): void {
		this.finishOpen("ended", reason ?? "The run ended before the retried request answered");
	}

	private finishOpen(end: OutageEnd, finalError: string, cancelledBeforeRetry = false): void {
		if (this.attempt === 0) return;
		const attempt = this.attempt;
		const offlineMs = this.endOutage(end);
		this.resetAttempts();
		this.host.emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError,
			...(end === "cancelled" ? { cancelled: true as const } : {}),
			...(cancelledBeforeRetry ? { cancelledBeforeRetry: true as const } : {}),
			...(offlineMs === undefined ? {} : { offlineMs }),
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff. "cancelled": `abort()` ended the wait, and the
	 * series is already closed; the run stops there rather than falling back or continuing.
	 */
	async prepare(message: AssistantMessage): Promise<RetryDecision> {
		const settings = this.host.session.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return "no_retry";
		}

		// The controller exists before the probe so `abort()` during it is not lost.
		const controller = new AbortController();
		this._abortController = controller;
		try {
			return await this.prepareWith(message, controller);
		} finally {
			if (this._abortController === controller) this._abortController = undefined;
		}
	}

	private async prepareWith(message: AssistantMessage, controller: AbortController): Promise<RetryDecision> {
		const settings = this.host.session.settingsManager.getRetrySettings();
		const offline = await offlineFailure(message.errorMessage ?? "");
		if (controller.signal.aborted) {
			if (this.attempt > 0) this.finishOpen("cancelled", "Retry cancelled", true);
			return "cancelled";
		}
		if (!offline && this._offlineSince !== undefined) {
			// The network is back and another failure took over: it gets the ordinary budget from the start.
			this.endOutage("network_back");
			this.resetAttempts();
		}
		const since = this._offlineSince ?? Date.now();
		// A stop keeps the completed attempt count so post-run handling can emit the final failure; a wait past the cap
		// (`noteRetryAfterBeyondCap` put the reason on the error) is no retry at all.
		const plan = decideRetry(settings, message, {
			...this.series(message),
			...(offline ? { offlineMs: Math.max(0, Date.now() - since) } : {}),
		});
		if (plan.action === "stop") return "no_retry";
		this.attempt++;

		this._firstFailureAt ??= Date.now();
		this._firstRequestAt ??= message.timestamp;
		if (plan.offline) {
			this._offlineSince = since;
			this._offlineAttempts++;
		}
		const { delayMs } = plan;

		this.host.emit({
			type: "auto_retry_start",
			attempt: this.attempt,
			maxAttempts: plan.maxAttempts,
			delayMs,
			// Offline, the machine's own network is down: the line names the outage, not one endpoint.
			errorMessage: plan.offline
				? message.errorMessage || "Unknown error"
				: retryFailureText(message, this.host.modelForMessage(message)?.baseUrl),
			...(plan.offline ? { offlineSince: since } : {}),
		});

		const omittedId = this.host.omitRecoveryAttempt(message);
		try {
			await sleepUnlessAborted(delayMs, controller.signal, createAbortError);
		} catch (error) {
			if (!controller.signal.aborted) throw error;
			if (omittedId) this.host.session.sessionManager.appendCustomEntry(RETRY_CANCELLED_ENTRY, omittedId);
			this.finishOpen("cancelled", "Retry cancelled", true);
			return "cancelled";
		}

		// Back online: the note goes in before the retry, so the resumed request already knows how long it was away.
		if (this._offlineSince !== undefined && !(await isMachineOffline())) this.endOutage("resumed");
		if (controller.signal.aborted) {
			if (omittedId) this.host.session.sessionManager.appendCustomEntry(RETRY_CANCELLED_ENTRY, omittedId);
			this.finishOpen("cancelled", "Retry cancelled", true);
			return "cancelled";
		}
		return "retry";
	}

	/** Cancel the wait before a retry: `prepare` answers "cancelled" and the run ends with the failure it was retrying. */
	abort(): void {
		this._abortController?.abort();
	}
}
