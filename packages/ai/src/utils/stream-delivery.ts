import type { AssistantContent, AssistantMessage, AssistantMessageEvent } from "../types/messages.ts";

/**
 * One request's provider and runtime can be separated by several eager forwarding streams. Count each
 * update at its source and release it only where the runtime consumes it. The runtime supplies the window.
 * A credential retry can hold a start event until the first content event, so starts never take a slot.
 */
export class StreamDelivery {
	private readonly published = new WeakSet<AssistantMessage>();
	private readonly blocks = new StreamingBlocks();
	private outstanding = 0;
	private resume?: () => void;
	private closed = false;
	pending?: Promise<void>;

	private readonly limit: number;
	private readonly signal: AbortSignal;

	constructor(limit: number, signal: AbortSignal) {
		this.limit = limit;
		this.signal = signal;
		if (signal.aborted) this.closed = true;
		else signal.addEventListener("abort", this.close, { once: true });
	}

	publish(event: AssistantMessageEvent): AssistantMessageEvent {
		if (this.closed || !("partial" in event)) return event;
		const partial = this.blocks.snapshot(event);
		if (event.type === "start") return { ...event, partial };
		const update = { ...event, partial };
		this.published.add(partial);
		if (++this.outstanding >= this.limit && !this.pending) {
			this.pending = new Promise<void>((resolve) => { this.resume = resolve; });
		}
		return update;
	}

	/** True if the producer captured the partial before mutating it for the next update. */
	receive(event: AssistantMessageEvent): boolean {
		if (!("partial" in event) || !this.published.delete(event.partial)) return false;
		if (--this.outstanding < this.limit && this.pending) this.release();
		return true;
	}

	private release(): void {
		this.resume?.();
		this.resume = undefined;
		this.pending = undefined;
	}

	readonly close = (): void => {
		this.closed = true;
		this.blocks.reset();
		this.signal.removeEventListener("abort", this.close);
		this.release();
	};
}

function copyBlock(block: AssistantContent): AssistantContent {
	return block.type === "text" && block.annotations
		? { ...block, annotations: block.annotations.slice() }
		: { ...block };
}

/** A custom stream can replace or edit any block between reads. */
export function snapshotAssistant(partial: AssistantMessage): AssistantMessage {
	const message = { ...partial, content: partial.content.map(copyBlock) };
	if (partial.usage) message.usage = { ...partial.usage, cost: { ...partial.usage.cost } };
	return message;
}

// Content is read by full-message listeners. Delta-only readers and skipped updates never need the array.
const deferred = new WeakMap<AssistantMessage, () => AssistantContent[]>();

function deferContent(message: AssistantMessage, read: () => AssistantContent[]): AssistantMessage {
	deferred.set(message, read);
	Object.defineProperty(message, "content", {
		configurable: true,
		enumerable: true,
		get: read,
		set(value: AssistantContent[]) {
			deferred.delete(this);
			Object.defineProperty(this, "content", { value, configurable: true, enumerable: true, writable: true });
		},
	});
	return message;
}

/** Preserve the two message envelopes without forcing a full content read on every runtime echo. */
export function copyAssistantSnapshot(message: AssistantMessage): AssistantMessage {
	const read = deferred.get(message);
	if (!read) return { ...message };
	return Object.defineProperties({} as AssistantMessage, Object.getOwnPropertyDescriptors(message));
}

/**
 * SDK updates name the slot they changed. Keep immutable chunks of slots so a pending snapshot shares the
 * untouched chunks, even for interleaved calls. Only text/thinking/tool deltas and text boundaries use this
 * shortcut. Metadata-only updates, new requests and changes of provider output re-establish the whole baseline.
 */
const PAGE = 32;
class StreamingBlocks {
	private source?: AssistantContent[];
	private pages: AssistantContent[][] = [];
	private length = 0;

	reset(): void {
		this.source = undefined;
		this.pages = [];
		this.length = 0;
	}

	snapshot(event: Extract<AssistantMessageEvent, { partial: AssistantMessage }>): AssistantMessage {
		const partial = event.partial;
		const source = partial.content;
		const index = "contentIndex" in event ? event.contentIndex : -1;
		if (source.length <= 8 || event.type === "start" || event.type === "thinking_start" ||
			event.type === "thinking_end" || event.type === "toolcall_start" || event.type === "content_update") {
			this.reset();
			return snapshotAssistant(partial);
		}
		if (source !== this.source || source.length < this.length || source.length > this.length + 1 ||
			(source.length > this.length && index !== this.length) || index < 0 || index >= source.length) {
			this.pages = [];
			for (let i = 0; i < source.length; i += PAGE) this.pages.push(source.slice(i, i + PAGE).map(copyBlock));
			this.source = source;
		} else {
			const page = Math.floor(index / PAGE);
			this.pages = this.pages.slice();
			const chunk = this.pages[page]?.slice() ?? [];
			chunk[index % PAGE] = copyBlock(source[index]);
			this.pages[page] = chunk;
		}
		this.length = source.length;
		const message = { ...partial, usage: { ...partial.usage, cost: { ...partial.usage.cost } } };
		return deferContent(message, readPages(this.pages, this.length));
	}
}

function readPages(pages: AssistantContent[][], length: number): () => AssistantContent[] {
	let content: AssistantContent[] | undefined;
	return () => {
		if (!content) {
			content = new Array<AssistantContent>(length);
			for (let i = 0; i < length; i++) content[i] = copyBlock(pages[Math.floor(i / PAGE)][i % PAGE]);
			pages = [];
		}
		return content;
	};
}
