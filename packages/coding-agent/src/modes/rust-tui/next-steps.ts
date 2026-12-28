import type { ApplicationFrame, TerminalHostNextSteps } from "@octocodeai/octocode-contracts";
import type { AgentSession } from "../../core/agent-session.ts";
import { planConstraintActive } from "../../core/plan-state.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { draftNextSteps } from "../../core/runtime-agent/draft-next-steps.ts";
import { type NextStepsSlot, supportsNextSteps, withNextSteps } from "../../core/runtime-agent/next-steps.ts";

export function nextStepsEnabled(session: AgentSession): boolean {
	const settings = session.settingsManager;
	return (
		settings.isProjectTrusted() &&
		supportsNextSteps(session.model?.api) &&
		(settings.getGlobalSettings().terminal?.nextSteps ?? SETTINGS_DEFAULTS.terminal.nextSteps)
	);
}

interface Delivery {
	run(work: () => Promise<void>): void;
	offer(frame: TerminalHostNextSteps): void;
	closed(): boolean;
	draft: typeof draftNextSteps;
}

interface Offer extends NextStepsSlot {
	session: AgentSession;
	question: string;
	pending?: AbortController;
	sessionId: string;
	submitId: string;
	runId?: string;
	messageId?: string;
}

/** One live terminal connection. Only application events actually forwarded to this client can complete an offer. */
export class TerminalNextSteps {
	private current?: Offer;
	private readonly delivery?: Delivery;
	constructor(delivery?: Delivery) {
		this.delivery = delivery;
	}

	clear(): void {
		const previous = this.current;
		this.current = undefined;
		previous?.pending?.abort();
	}

	start<T>(session: AgentSession, submitId: string, text: string, submit: () => T): T {
		this.clear();
		if (
			!session.isIdle ||
			!nextStepsEnabled(session) ||
			!session.getActiveToolNames().length ||
			session.getToolDefinition("suggest_next_steps")
		)
			return submit();
		const model = session.model;
		const slot: Offer = {
			session,
			question: text,
			sessionId: session.sessionId,
			submitId,
			active: () =>
				this.current === slot &&
				session.sessionId === slot.sessionId &&
				session.model?.id === model?.id &&
				session.model?.provider === model?.provider &&
				session.model?.api === model?.api &&
				!session.isCompacting &&
				!session.retryAttempt &&
				!planConstraintActive(session.sessionManager) &&
				!session.getQueuedInputs().length &&
				nextStepsEnabled(session),
		};
		this.current = slot;
		return withNextSteps({ agent: session.agent, text, slot }, submit);
	}

	// A settled run never waits for suggestions. Reserve the slot before
	// scheduling so duplicate settlement cannot start another request.
	private schedule(slot: Offer, ids: Omit<TerminalHostNextSteps, "steps">, answer: string, delivery: Delivery): void {
		const controller = new AbortController();
		slot.pending = controller;
		delivery.run(async () => {
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
			try {
				if (!slot.active() || delivery.closed()) return;
				const steps = await delivery.draft(slot.session, slot.question, answer, signal);
				if (steps && !signal.aborted && slot.active() && !delivery.closed()) delivery.offer({ ...ids, steps });
			} finally {
				if (this.current === slot) this.clear();
			}
		});
	}

	/** Called after the bridge writes the frame, including when output has been backpressured. */
	forwarded(frame: ApplicationFrame): TerminalHostNextSteps | undefined {
		const slot = this.current;
		if (!slot) return;
		if (frame.type !== "event" || frame.cursor.sessionId !== slot.sessionId) {
			this.clear();
			return;
		}
		const { event } = frame;
		switch (event.type) {
			case "run.started":
				if (slot.runId !== undefined) this.clear();
				else slot.runId = event.runId;
				break;
			case "message.started":
			case "message.completed":
				if (slot.pending) {
					this.clear();
					break;
				}
				if (event.message.role === "assistant") {
					const m = event.message;
					slot.messageId =
						event.type === "message.completed" &&
						m.complete &&
						m.status === "completed" &&
						m.stopReason === "stop" &&
						m.text.trim()
							? m.id
							: undefined;
				}
				break;
			case "run.settled": {
				if (slot.pending) break;
				if (
					!slot.active() ||
					slot.runId !== event.runId ||
					!slot.messageId ||
					event.aborted ||
					event.outcome?.status !== "completed" ||
					event.outcome.warning
				) {
					this.clear();
					break;
				}
				const ids = {
					type: "host.nextSteps" as const,
					sessionId: slot.sessionId,
					submitId: slot.submitId,
					runId: event.runId,
					messageId: slot.messageId,
				};
				if (slot.steps) {
					this.clear();
					return { ...ids, steps: slot.steps };
				}
				if (slot.fallbackAnswer && this.delivery && !this.delivery.closed()) {
					this.schedule(slot, ids, slot.fallbackAnswer, this.delivery);
				} else this.clear();
				break;
			}
			case "application.error":
			case "session.reset":
				this.clear();
				break;
			case "session.awaiting":
				if (event.awaiting) this.clear();
				break;
			case "session.status":
				// A local rate-limit wait precedes the first attempt. A real retry invalidates the offer.
				if (event.status === "compacting" || (event.status === "retrying" && event.retry?.kind !== "cooldown"))
					this.clear();
				break;
			case "queue.changed":
				if (event.steering.length || event.followUp.length) this.clear();
				break;
			default:
				break;
		}
	}
}
