import type { StreamDelivery } from "./stream-delivery.ts";
import type { AssistantMessage, AssistantMessageEvent } from "../types/messages.ts";

class FifoQueue<T> {
	private incoming: T[] = [];
	private outgoing: T[] = [];

	get length(): number {
		return this.incoming.length + this.outgoing.length;
	}

	enqueue(value: T): void {
		this.incoming.push(value);
	}

	dequeue(): T | undefined {
		if (this.outgoing.length === 0) {
			while (this.incoming.length > 0) {
				this.outgoing.push(this.incoming.pop()!);
			}
		}
		return this.outgoing.pop();
	}
}

export class EventStream<T, R = T> implements AsyncIterable<T> {
	private queue: FifoQueue<T> | undefined = new FifoQueue<T>();
	private waiting = new FifoQueue<(value: IteratorResult<T>) => void>();
	protected done = false;
	private finalResultPromise: Promise<R>;
	private resolveFinalResult!: (result: R) => void;
	private isComplete: (event: T) => boolean;
	private extractResult: (event: T) => R;

	constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
		this.isComplete = isComplete;
		this.extractResult = extractResult;
		this.finalResultPromise = new Promise((resolve) => {
			this.resolveFinalResult = resolve;
		});
	}

	push(event: T): void {
		if (this.done) return;

		if (this.isComplete(event)) {
			this.done = true;
			this.resolveFinalResult(this.extractResult(event));
		}

		// Deliver to waiting consumer or queue it
		const waiter = this.waiting.dequeue();
		if (waiter) {
			waiter({ value: event, done: false });
		} else {
			this.queue?.enqueue(event);
		}
		if (this.done) this.finishWaitingConsumers();
	}

	end(result?: R): void {
		this.done = true;
		if (result !== undefined) {
			this.resolveFinalResult(result);
		}
		this.finishWaitingConsumers();
	}

	private finishWaitingConsumers(): void {
		// Notify all waiting consumers that we're done
		while (this.waiting.length > 0) {
			const waiter = this.waiting.dequeue()!;
			waiter({ value: undefined as any, done: true });
		}
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			if (this.queue?.length) {
				yield this.queue.dequeue()!;
			} else if (this.done) {
				return;
			} else {
				const result = await new Promise<IteratorResult<T>>((resolve) => this.waiting.enqueue(resolve));
				if (result.done) return;
				yield result.value;
			}
		}
	}

	/** For complete* wrappers that own the stream and never expose an iterator. */
	static resultOnly<T, R>(stream: EventStream<T, R>): Promise<R> {
		// Custom provider streams can implement the protocol without our queue.
		if (stream instanceof EventStream) stream.queue = undefined;
		return stream.result();
	}

	protected get resultOnly(): boolean {
		return this.queue === undefined;
	}

	result(): Promise<R> {
		return this.finalResultPromise;
	}
}

/**
 * Event stream of one assistant response. It also times the response: the final message (`done` or `error` event, or
 * the result passed to `end()`) gets `durationMs`, measured with a monotonic clock from the stream's creation, unless
 * the message already has one or its `timestamp` predates the stream. A stream that forwards a response which started
 * elsewhere, such as a deferred result fetched later, therefore leaves it untimed. The first content event (any event
 * but `start`, `done` and `error`) sets `firstTokenMs` on the same message, and the longest wait between two events
 * (from the stream's creation to its end) sets `longestGapMs`.
 */
export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	readonly #startedAt = Date.now();
	readonly #startedAtMonotonic = performance.now();
	#firstContentAt: number | undefined;
	#lastEventAt = this.#startedAtMonotonic;
	#longestGap = 0;

	private readonly delivery?: StreamDelivery;

	constructor(delivery?: StreamDelivery) {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") {
					return event.message;
				} else if (event.type === "error") {
					return event.error;
				}
				throw new Error("Unexpected event type for final result");
			},
		);
		this.delivery = delivery;
	}

	/** Runtime delivery snapshots the partial on push. A result-only caller discards it altogether. */
	get canReusePartial(): boolean {
		return this.delivery !== undefined || this.resultOnly;
	}

	/** A producer can pause between chunks without imposing any wait on standalone streams. */
	get pendingDelivery(): Promise<void> | undefined {
		return this.delivery?.pending;
	}

	/** A provider changed earlier content without emitting an indexed event for it. */
	invalidateContent(): void {
		this.delivery?.invalidateContent();
	}

	override push(event: AssistantMessageEvent): void {
		this.#markEvent();
		if (this.#firstContentAt === undefined && event.type !== "start" && event.type !== "done" && event.type !== "error")
			this.#firstContentAt = performance.now();
		if (event.type === "done") this.#time(event.message);
		else if (event.type === "error") this.#time(event.error);
		super.push(this.delivery && !this.done ? this.delivery.publish(event) : event);
	}

	override end(result?: AssistantMessage): void {
		this.#markEvent();
		if (result !== undefined) this.#time(result);
		super.end(result);
	}

	#markEvent(): void {
		if (this.done) return;
		const now = performance.now();
		this.#longestGap = Math.max(this.#longestGap, now - this.#lastEventAt);
		this.#lastEventAt = now;
	}

	#time(message: AssistantMessage): void {
		if (this.done || message.durationMs !== undefined || message.timestamp < this.#startedAt) return;
		message.durationMs = Math.max(0, Math.round(performance.now() - this.#startedAtMonotonic));
		if (this.#firstContentAt !== undefined && message.firstTokenMs === undefined)
			message.firstTokenMs = Math.max(0, Math.round(this.#firstContentAt - this.#startedAtMonotonic));
		message.longestGapMs ??= Math.round(this.#longestGap);
	}
}

export function createAssistantMessageEventStream(delivery?: StreamDelivery): AssistantMessageEventStream {
	return new AssistantMessageEventStream(delivery);
}
