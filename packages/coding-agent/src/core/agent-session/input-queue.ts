/**
 * Messages waiting for the agent: queued steering and follow-up input with the metadata
 * `user_input` handlers receive, next-turn asides, and context-only custom messages held until the
 * current turn's tool results are in.
 */

import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { adoptDeliveredOrigins, type InputOrigin as ClientOrigin } from "../input-origin.ts";
import type { CustomMessage } from "../messages.ts";
import { appendCustomBatch } from "./custom-receipt.ts";
import { UserInputRecords, type QueuedEntry } from "./input-records.ts";
import { QueuedMail } from "./queued-mail.ts";
import { recordRunWarning, type RunOutcome } from "./run-outcome.ts";
import type { QueuedInput, ReleasedQueuedInput } from "./types.ts";

export class SessionInputQueue extends UserInputRecords {
	private readonly mail = new QueuedMail();
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];

	get pendingCustomMessages(): readonly CustomMessage[] {
		return this._pendingCustomMessages;
	}

	/** Delivery of `message` begins: it leaves the queue and can no longer be edited. Returns the client it was sent from. */
	consumeQueuedUserMessage(message: AgentMessage): ClientOrigin | undefined {
		if (message.role === "custom") this.mail.take(message);
		if (message.role !== "user" || this._selected.has(message)) return undefined;
		const index = this._queued.findIndex((entry) => entry.message === message);
		if (index === -1) return undefined;
		const [entry] = this._queued.splice(index, 1);
		this._emitQueueUpdate();
		return entry.client;
	}

	/** Selection is atomic. Publish the remaining queue once and adopt the client before notifying listeners. */
	deliverSelected(messages: readonly AgentMessage[]): void {
		const selected = new Set<AgentMessage>();
		for (const message of messages) {
			if (message.role === "custom") this.mail.take(message);
			if (message.role === "user") selected.add(message);
		}
		if (!selected.size || !this._queued.length) return;
		const remaining: QueuedEntry[] = [];
		for (const entry of this._queued) {
			if (selected.has(entry.message)) this._selected.set(entry.message, { entry, content: entry.message.content });
			else remaining.push(entry);
		}
		if (remaining.length === this._queued.length) return;
		this._queued = remaining;
		adoptDeliveredOrigins(messages.flatMap((message) => this._selected.get(message)?.entry.client ?? []));
		this._emitQueueUpdate();
	}

	/** A poll may be returned before selection. Reinsert only entries removed from the session view. */
	restoreSelected(kind: QueuedEntry["mode"], messages: readonly AgentMessage[]): void {
		const restored: QueuedEntry[] = [];
		for (const message of messages) {
			if (message.role === "custom") this.mail.add(message, kind === "steer");
			const selected = this._selected.get(message);
			if (!selected) continue;
			this._selected.delete(message);
			selected.entry.message.content = selected.content;
			restored.push(selected.entry);
		}
		if (restored.length) {
			this._queued = [...restored, ...this._queued];
			this._emitQueueUpdate();
		}
	}

	/**
	 * Replace the text of a queued message, keeping its attachments, position and kind. Empty or whitespace-only
	 * text removes it. "missing" means it is gone, usually because delivery had begun.
	 */
	replace(id: string, text: string): "replaced" | "removed" | "missing" {
		const entry = this._queued.find((candidate) => candidate.id === id);
		if (!entry || !this.host.session.agent.hasQueuedMessage(entry.message)) return "missing";
		if (!text.trim()) {
			return this.remove(id) ? "removed" : "missing";
		}
		this.save(this._queued, { entry, text });
		this._setText(entry, text);
		this._emitQueueUpdate();
		return "replaced";
	}

	private _setText(entry: QueuedEntry, text: string): void {
		const { message } = entry;
		const parts = Array.isArray(message.content) ? message.content : [];
		const attachments = parts.filter((part) => part.type !== "text");
		message.content = [{ type: "text", text }, ...attachments];
		entry.text = text;
		entry.prompt = text;
		const input = this._pendingUserInputs.get(message);
		if (input) this._pendingUserInputs.set(message, { ...input, text, expandedPaths: undefined });
	}

	/** Take a message out of delivery while it is edited; undefined when delivery has begun or it is already held. */
	hold(id: string): QueuedInput | undefined {
		const entry = this._queued.find((candidate) => candidate.id === id);
		if (!entry || entry.held || !this.host.session.agent.hasQueuedMessage(entry.message)) return undefined;
		this.save(this._queued.map((current) => (current === entry ? { ...entry, held: true } : current)));
		this.host.session.agent.removeQueuedMessage(entry.message);
		entry.held = true;
		this._emitQueueUpdate();
		return this.queuedInputs.find((candidate) => candidate.id === id);
	}

	/**
	 * Put a held message back before the next queued message of its kind, with new text when given (blank removes it).
	 * With no run active it leaves the queue ("idle"): a queued message would otherwise wait for an unrelated run.
	 */
	release(id: string, text?: string): ReleasedQueuedInput {
		const entry = this._queued.find((candidate) => candidate.id === id && candidate.held);
		if (!entry) return { outcome: "missing" };
		const remove = text !== undefined && !text.trim();
		const edit = text !== undefined && text !== entry.text ? { entry, text } : undefined;
		if (remove || (!this.host.session.isStreaming && !this.host.session.isManualCompactionRunning)) {
			const rest = this._queued.filter((current) => current !== entry);
			this.save(rest);
			this._queued = rest;
			this._emitQueueUpdate();
			if (remove) return { outcome: "removed" };
			if (edit) this._setText(entry, edit.text);
			const parts = Array.isArray(entry.message.content) ? entry.message.content : [];
			return {
				outcome: "idle",
				mode: entry.mode,
				text: entry.text,
				images: parts.filter((part) => part.type === "image"),
				source: this._pendingUserInputs.get(entry.message)?.source ?? "interactive",
			};
		}
		const agent = this.host.session.agent;
		const from = this._queued.indexOf(entry);
		const next = this._queued.find(
			(candidate, i) => i > from && candidate.mode === entry.mode && agent.hasQueuedMessage(candidate.message),
		);
		this.save(
			this._queued.map((current) => (current === entry ? { ...entry, held: undefined } : current)),
			edit,
		);
		delete entry.held;
		if (edit) this._setText(entry, edit.text);
		agent.placeQueuedMessage(entry.message, entry.mode, next?.message);
		this._emitQueueUpdate();
		return { outcome: "queued" };
	}

	/** Switch a queued message between the steering and follow-up queues; it goes last among its new kind. */
	setMode(id: string, mode: "steer" | "followUp"): boolean {
		const entry = this._queued.find((candidate) => candidate.id === id);
		if (!entry || !this.host.session.agent.hasQueuedMessage(entry.message)) return false;
		if (entry.mode === mode) return true;
		const next = [...this._queued.filter((candidate) => candidate !== entry), { ...entry, mode }];
		this.save(next);
		this.host.session.agent.placeQueuedMessage(entry.message, mode);
		this._origins.set(entry.message, mode === "steer" ? "steer" : "follow-up");
		this._queued = next;
		this._emitQueueUpdate();
		return true;
	}

	/** Take one message out of the queue so it is never delivered; undefined when it is no longer queued. */
	remove(id: string): QueuedInput | undefined {
		const queued = this.queuedInputs.find((candidate) => candidate.id === id);
		if (!queued) return undefined;
		const entry = this._queued.find((candidate) => candidate.id === id);
		if (!entry || !this.host.session.agent.hasQueuedMessage(entry.message)) return undefined;
		const rest = this._queued.filter((current) => current !== entry);
		this.save(rest);
		this.host.session.agent.removeQueuedMessage(entry.message);
		this._queued = rest;
		this._emitQueueUpdate();
		return queued;
	}

	/** Swap a queued message with its neighbour of the same kind; false at either end or when not queued. */
	move(id: string, direction: "up" | "down"): boolean {
		const entry = this._queued.find((candidate) => candidate.id === id);
		if (!entry) return false;
		const siblings = this._entries(entry.mode);
		const from = siblings.indexOf(entry);
		const neighbour = siblings[direction === "up" ? from - 1 : from + 1];
		if (!neighbour) return false;
		const agent = this.host.session.agent;
		if (!agent.hasQueuedMessage(entry.message) || !agent.hasQueuedMessage(neighbour.message)) return false;
		const a = this._queued.indexOf(entry);
		const b = this._queued.indexOf(neighbour);
		const next = this._queued.slice();
		[next[a], next[b]] = [neighbour, entry];
		this.save(next);
		agent.swapQueuedMessages(entry.message, neighbour.message);
		this._queued = next;
		this._emitQueueUpdate();
		return true;
	}

	clear(): { steering: string[]; followUp: string[] } {
		const steering = this._texts("steer");
		const followUp = this._texts("followUp");
		this.save([]);
		this._queued = [];
		this.host.session.agent.clearAllQueues();
		this.mail.clear();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	get pendingMessageCount(): number {
		return this._queued.length;
	}

	/** Whether a queued user message is ready for delivery (entries held for editing are out of the agent's queue). */
	get hasDeliverableMessages(): boolean {
		return this._queued.some((entry) => !entry.held && this.host.session.agent.hasQueuedMessage(entry.message));
	}

	addNextTurnMessage(message: CustomMessage): void {
		this._pendingNextTurnMessages.push(message);
	}

	/** Take the pending "nextTurn" messages, which go with the next starting message. */
	takeNextTurnMessages(): CustomMessage[] {
		const messages = this._pendingNextTurnMessages;
		this._pendingNextTurnMessages = [];
		return messages;
	}

	noteQueuedCustomMessage(message: CustomMessage, steering: boolean): void {
		this.mail.add(message, steering);
	}

	/** Only steered mail makes a running tool yield. Follow-ups wait until the run would otherwise stop. */
	get hasWaitingCustomMessages(): boolean {
		return this.mail.waiting(this.host.session.agent);
	}

	isCustomMessageQueued(details: object): boolean {
		return !!this.mail.find(details, this.host.session.agent);
	}

	/** Replace by details identity while the message is waiting, including deferred context-only messages. */
	replaceQueuedCustomMessage(details: object, content: string): boolean {
		const message =
			this.mail.find(details, this.host.session.agent) ??
			this._pendingCustomMessages.find((waiting) => waiting.details === details);
		if (message) message.content = content;
		return message !== undefined;
	}

	addPendingCustomMessage(message: CustomMessage): void {
		this._pendingCustomMessages.push(message);
	}

	appendCustomMessage(appMessage: CustomMessage): void {
		appendCustomBatch(this.host, [appMessage]);
	}

	/** A write failure leaves the unwritten suffix queued and warns without failing the active run. */
	flushDuringRun(outcome: RunOutcome): void {
		try {
			this.flushPendingCustomMessages();
		} catch (error) {
			recordRunWarning(outcome, errorMessage(error));
		}
	}

	flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		appendCustomBatch(this.host, pending, (unwritten) => {
			this._pendingCustomMessages = [...unwritten, ...this._pendingCustomMessages];
		});
	}
}
