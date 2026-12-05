import { randomUUID } from "node:crypto";
import type { ApplicationEvent, ApplicationSnapshot } from "@octocodeai/octocode-contracts";
import type { RunOutcome } from "../../agent-session/run-outcome.ts";
import type { AgentSessionEvent } from "../../agent-session/types.ts";
import {
	cooldownWaitText,
	modelWaitText,
	offlineRetryText,
	retryLabel,
	retryText,
} from "../../agent-session/model-wait.ts";
import type { ApplicationRuntimeState } from "../state.ts";
import type { ApplicationTranscript } from "../transcript.ts";
import type { ApplicationActivities } from "./activities.ts";
import { queuePreview } from "./projection.ts";
import type { StreamHint } from "./wire.ts";

type ShownStatus = Pick<
	ApplicationRuntimeState,
	"status" | "statusDetail" | "statusUntil" | "statusCompaction" | "statusRetry"
>;
type SessionRetry = NonNullable<ApplicationSnapshot["statusRetry"]>;
type SessionCompaction = NonNullable<ApplicationSnapshot["statusCompaction"]>;
type ApplicationRunOutcome = NonNullable<Extract<ApplicationEvent, { type: "run.settled" }>["outcome"]>;

/**
 * The session's `status` from the causes that overlap: a compaction, a retry, a request waiting out its provider's
 * rate-limit cool-down and a quiet model request. A compaction wins, then a retry that still waits out its delay, then
 * the cool-down (shown as retrying, until it ends), then a quiet request, then a retry whose attempt is already out.
 * So a quiet request never hides a compaction or a pending retry, and when it ends the status goes back to what it was.
 */
export class SessionStatusTracker {
	/** The running compaction's reason and progress, until it ends. */
	private compaction: SessionCompaction | undefined;
	private retry: { detail: string; until: number; kind: SessionRetry } | undefined;
	private quiet: string | undefined;
	private cooldown: { detail: string; until: number } | undefined;

	/** Takes the status causes `event` changes; returns the status event when what `shown` says must change. */
	next(event: AgentSessionEvent, shown: ShownStatus): ApplicationEvent | undefined {
		switch (event.type) {
			case "compaction_start":
				this.compaction = { reason: event.reason };
				break;
			case "compaction_progress":
				this.compaction = {
					reason: event.reason,
					elapsedMs: Math.max(0, event.elapsedMs),
					receivedChars: Math.max(0, Math.floor(event.receivedChars)),
				};
				break;
			case "compaction_end":
				this.compaction = undefined;
				break;
			case "auto_retry_start":
				this.retry = {
					detail:
						event.offlineSince === undefined
							? retryText(event.attempt, event.maxAttempts)
							: offlineRetryText(event.attempt, event.errorMessage),
					until: Date.now() + event.delayMs,
					kind:
						event.offlineSince === undefined
							? {
									kind: "attempt",
									attempt: event.attempt,
									max: Math.max(0, event.maxAttempts),
									label: retryLabel(event.attempt, event.maxAttempts),
								}
							: {
									kind: "offline",
									attempt: event.attempt,
									label: offlineRetryText(event.attempt, event.errorMessage),
								},
				};
				break;
			case "auto_retry_end":
				this.retry = undefined;
				break;
			case "model_wait":
				this.quiet = event.idleMs > 0 ? modelWaitText(event.idleMs) : undefined;
				this.cooldown = event.cooldown && {
					detail: cooldownWaitText(event.cooldown.provider),
					until: event.cooldown.until,
				};
				break;
			default:
				return undefined;
		}
		const next = this.current();
		if (
			next.status === shown.status &&
			next.detail === shown.statusDetail &&
			next.until === shown.statusUntil &&
			JSON.stringify(next.compaction) === JSON.stringify(shown.statusCompaction) &&
			JSON.stringify(next.retry) === JSON.stringify(shown.statusRetry)
		)
			return undefined;
		return { type: "session.status", ...next };
	}

	private current(): {
		status: ShownStatus["status"];
		detail?: string;
		until?: number;
		retry?: SessionRetry;
		compaction?: SessionCompaction;
	} {
		if (this.compaction) return { status: "compacting", compaction: { ...this.compaction } };
		const retry = this.retry && {
			status: "retrying" as const,
			detail: this.retry.detail,
			until: this.retry.until,
			retry: this.retry.kind,
		};
		if (retry && retry.until > Date.now()) return retry;
		if (this.cooldown)
			return {
				status: "retrying",
				detail: this.cooldown.detail,
				until: this.cooldown.until,
				retry: { kind: "cooldown", label: this.cooldown.detail },
			};
		if (this.quiet) return { status: "stalled", detail: this.quiet };
		return retry ?? { status: "idle" };
	}
}

/** Publish the lifecycle event an engine event maps to, if any. */
function publishLifecycle(
	event: AgentSessionEvent,
	state: ShownStatus & Pick<ApplicationRuntimeState, "runId">,
	status: SessionStatusTracker,
	publish: (event: ApplicationEvent) => void,
): void {
	const lifecycle = lifecycleEvent(event, state.runId) ?? status.next(event, state);
	if (lifecycle) publish(lifecycle);
}

/** Build the fallback error event emitted when normalizing or projecting session content throws. */
export function contentUnavailableError(error: unknown): ApplicationEvent {
	const detail = error instanceof Error ? error.message.slice(0, 500) : "Projection failed";
	return {
		type: "application.error",
		id: randomUUID(),
		code: "content-unavailable",
		message: `Some content could not be displayed; the original remains in the session. ${detail}`,
	};
}

/** Route one session event through transcript, tool, lifecycle, and activity projectors. */
export function projectSessionEvent(
	event: AgentSessionEvent,
	ctx: {
		transcript: ApplicationTranscript;
		activities: ApplicationActivities;
		status: SessionStatusTracker;
		state: ShownStatus & Pick<ApplicationRuntimeState, "runId">;
		isDisposed: () => boolean;
		publish: (event: ApplicationEvent, hint?: StreamHint) => boolean;
		emitStream: (event: ApplicationEvent, hint?: StreamHint) => void;
	},
): void {
	switch (event.type) {
		case "message_start":
		case "message_end":
		case "message_update":
			ctx.transcript.message(event, ctx.publish, ctx.emitStream);
			break;
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_end":
			ctx.publish(ctx.transcript.tool(event));
			break;
		default:
			publishLifecycle(event, ctx.state, ctx.status, (lifecycle) => ctx.publish(lifecycle));
	}
	if (ctx.isDisposed()) return;
	const activity = ctx.activities.project(event);
	if (activity) ctx.publish({ type: "session.activity", activity });
}

/** Translate engine run and queue events; the application store owns their state. */
function lifecycleEvent(event: AgentSessionEvent, runId?: string): ApplicationEvent | undefined {
	switch (event.type) {
		case "agent_start":
			return { type: "run.started", runId: randomUUID() };
		case "agent_settled":
			return {
				type: "run.settled",
				runId: runId ?? "unknown",
				aborted: event.aborted,
				...(event.outcome ? { outcome: runOutcome(event.outcome) } : {}),
			};
		case "queue_update":
			return {
				type: "queue.changed",
				steering: queuePreview([...event.steering]),
				followUp: queuePreview([...event.followUp]),
			};
		default:
			return undefined;
	}
}

/** Longest outcome text a client gets (`ApplicationRunOutcomeSchema`). */
const OUTCOME_TEXT_MAX = 1000;

/** What a settled run's outcome says beyond its messages: its status, why it failed, and a warning about it. */
function runOutcome(outcome: RunOutcome): ApplicationRunOutcome {
	const { status, errorMessage, warning } = outcome;
	return {
		status,
		...(errorMessage ? { errorMessage: errorMessage.slice(0, OUTCOME_TEXT_MAX) } : {}),
		...(warning ? { warning: warning.slice(0, OUTCOME_TEXT_MAX) } : {}),
	};
}
