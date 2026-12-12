import type { ApplicationEvent, ApplicationSnapshot } from "@octocodeai/octocode-contracts";
import type { AgentSessionEvent } from "../../agent-session/types.ts";
import {
	cooldownWaitText,
	modelWaitText,
	offlineRetryText,
	retryLabel,
	retryText,
} from "../../agent-session/model-wait.ts";
import type { ApplicationRuntimeState } from "../state.ts";

type ShownStatus = Pick<
	ApplicationRuntimeState,
	"status" | "statusDetail" | "statusUntil" | "statusCompaction" | "statusRetry"
>;
type SessionRetry = NonNullable<ApplicationSnapshot["statusRetry"]>;
type SessionCompaction = NonNullable<ApplicationSnapshot["statusCompaction"]>;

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
