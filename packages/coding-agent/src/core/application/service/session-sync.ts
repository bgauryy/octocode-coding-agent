import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { ApplicationEvent } from "@octocodeai/octocode-contracts";
import { RETRY_CANCELLED_ENTRY, type AgentSessionEvent } from "../../agent-session/types.ts";
import { cloneDisplay } from "../normalize.ts";
import type { ApplicationSession } from "../session-port.ts";
import { type ApplicationStateStore, initialApplicationState } from "../state.ts";
import type { ApplicationTranscript } from "../transcript.ts";
import type { ApplicationActivities } from "./activities.ts";
import type { ContextSource } from "./context-source.ts";
import type { SessionFacts } from "./facts.ts";
import { applicationModel } from "./model.ts";
import type { ApplicationFrameStream } from "./stream.ts";

/** The parts of an `ApplicationService` that follow its session, and the service's own steps they call back. */
export interface SessionSyncParts {
	session(): ApplicationSession;
	readonly state: ApplicationStateStore;
	readonly transcript: ApplicationTranscript;
	readonly activities: ApplicationActivities;
	readonly source: ContextSource;
	readonly facts: SessionFacts;
	readonly stream: ApplicationFrameStream;
	/** The projection follows the session: from the first observer on. */
	following(): boolean;
	disposed(): boolean;
	project(event: AgentSessionEvent): void;
	publish(event: ApplicationEvent): void;
	/** Runs `work`; a failure is published as content that could not be shown. */
	safely(work: () => void): void;
	syncFacts(): void;
}

const stampOf = (message: unknown): number | undefined => (message as { timestamp?: number }).timestamp;
/** A message's identity across copies: the session file and the context may hold equal objects. */
const identity = (message: unknown): string =>
	`${(message as { role?: string }).role}:${stampOf(message)}:${JSON.stringify((message as { content?: unknown }).content)}`;

/**
 * How the service's projection keeps up with the session it serves: built from the session's messages and branch,
 * extended by messages nothing announced, and rebuilt (a `session.reset` and a stream `resync`) when the session was
 * replaced or its context changed underneath.
 */
export class SessionSync {
	private readonly parts: SessionSyncParts;

	constructor(parts: SessionSyncParts) {
		this.parts = parts;
	}

	private get currentSession(): string {
		return this.parts.state.getState().sessionId;
	}

	/** The transcript from the session's messages; `initial` projects them as the events would. */
	hydrate(initial = false): void {
		const { transcript } = this.parts;
		transcript.batch(() => {
			for (const message of this.shown()) {
				if (this.parts.disposed()) break;
				this.parts.safely(() =>
					initial
						? this.parts.project({ type: "message_end", message })
						: transcript.message({ type: "message_end", message }, () => {}),
				);
			}
		});
	}

	/**
	 * The session's messages plus the failed attempts a context edit set aside from the model context (a retry, a
	 * fallback or a recovery omits the failed reply and its tool results, `omitRecoveryAttempt`). They stay in the
	 * transcript with their error, each before the first message that is younger than its entry. Other omitted
	 * messages stay out: the edit meant them to leave the conversation.
	 */
	private shown(): readonly AgentMessage[] {
		const session = this.parts.session();
		const messages = session.messages ?? [];
		const branch = session.sessionManager?.getBranch() ?? [];
		const omitted = new Set<string>();
		const cancelled = new Set<unknown>();
		for (const entry of branch) {
			if (entry.type === "context_edit" && entry.replacement === null) omitted.add(entry.targetId);
			else if (entry.type === "custom" && entry.customType === RETRY_CANCELLED_ENTRY) cancelled.add(entry.data);
		}
		const failedCalls = new Set<string>();
		const dropped: { message: AgentMessage; at: number }[] = [];
		for (const entry of branch) {
			if (entry.type !== "message" || !omitted.has(entry.id)) continue;
			const { message } = entry;
			if (message.role === "assistant" && message.stopReason === "error") {
				for (const block of message.content) if (block.type === "toolCall") failedCalls.add(block.id);
			} else if (!(message.role === "toolResult" && failedCalls.has(message.toolCallId))) continue;
			// A retry cancelled before it ran leaves its attempt as the failure it was; otherwise the attempt reads as retried.
			dropped.push({
				message: cancelled.has(entry.id) ? message : Object.assign({}, message, { retried: true }),
				at: stampOf(message) ?? (Date.parse(entry.timestamp) || 0),
			});
		}
		if (dropped.length === 0) return messages;
		const seen = new Set(messages.map(identity));
		const result: AgentMessage[] = [...messages];
		for (const { message, at } of dropped) {
			if (seen.has(identity(message))) continue;
			const index = result.findIndex((m) => (stampOf(m) ?? 0) > at);
			result.splice(index < 0 ? result.length : index, 0, message);
		}
		return result;
	}

	/** The activities the session's branch holds. */
	seedActivities(): void {
		const { activities } = this.parts;
		activities.batch(() => {
			for (const entry of this.parts.session().sessionManager?.getBranch() ?? [])
				this.parts.safely(() => {
					activities.entry(entry);
				});
		});
	}

	/** Catches the projection up with the session: new messages, or a rebuild after a replacement or a context change. */
	check(): void {
		const { state, transcript, activities, source, facts, stream } = this.parts;
		const session = this.parts.session();
		const changedSession = this.currentSession !== session.sessionId;
		if (!this.parts.following()) {
			// Nothing is projected before the first observer: a new session only drops what the last one published.
			if (changedSession) this.forget();
			return;
		}
		const unseen = changedSession ? undefined : source.adopt(session, transcript);
		if (unseen) {
			// The context grew by messages nothing announced (a boundary draft): show them without rebuilding the rest.
			for (const message of unseen)
				this.parts.safely(() => transcript.message({ type: "message_end", message }, this.parts.publish));
			return;
		}
		state.setState({ sessionId: session.sessionId, model: applicationModel(session) });
		if (changedSession) {
			state.setState({ usage: undefined, quota: undefined, models: undefined, startupModel: undefined });
			facts.reset();
		}
		source.reset(session);
		stream.restart(true);
		transcript.clear();
		activities.clear();
		state.setState(
			changedSession
				? { ...initialApplicationState(session.sessionId), revision: state.getState().revision }
				: { errors: [] },
		);
		stream.resync("session-changed");
		this.hydrate();
		this.seedActivities();
		this.parts.publish({
			type: "session.reset",
			...transcript.window(),
			...activities.window(),
			errors: cloneDisplay(state.getState().errors),
		});
		this.parts.syncFacts();
	}

	/** Before the first observer: the published domain events and notices of the session that ended are dropped. */
	private forget(): void {
		const { state, activities, facts, stream } = this.parts;
		const session = this.parts.session();
		stream.restart(true);
		activities.clear();
		facts.reset();
		state.setState({
			...initialApplicationState(session.sessionId),
			revision: state.getState().revision,
			model: applicationModel(session),
		});
	}
}
