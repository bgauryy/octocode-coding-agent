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
		const update =
			event.type === "toolcall_end" ? { ...event, partial, toolCall: { ...event.toolCall } } : { ...event, partial };
		this.published.add(partial);
		if (++this.outstanding >= this.limit && !this.pending) {
			this.pending = new Promise<void>((resolve) => {
				this.resume = resolve;
			});
		}
		return update;
	}

	/** True if the producer captured the partial before mutating it for the next update. */
	receive(event: AssistantMessageEvent): boolean {
		if (!("partial" in event) || !this.published.delete(event.partial)) return false;
		if (--this.outstanding < this.limit && this.pending) this.release();
		return true;
	}

	invalidateContent(): void {
		this.blocks.reset();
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
function deferContent(message: AssistantMessage, read: () => AssistantContent[]): AssistantMessage {
	Object.defineProperty(message, "content", {
		configurable: true,
		enumerable: true,
		get: read,
		set(value: AssistantContent[]) {
			Object.defineProperty(this, "content", { value, configurable: true, enumerable: true, writable: true });
		},
	});
	return message;
}

/** Preserve the two message envelopes without forcing a full content read on every runtime echo. */
export function copyAssistantSnapshot(message: AssistantMessage): AssistantMessage {
	if (!Object.getOwnPropertyDescriptor(message, "content")?.get) return { ...message };
	return Object.defineProperties({} as AssistantMessage, Object.getOwnPropertyDescriptors(message));
}

/**
 * Each SDK event names the slot it changed. Copy the path to that slot in an immutable tree, sharing
 * other branches across queued updates. A flat array of pages would still copy a growing table per
 * delta. Only a listener that reads the full message pays to materialize all its blocks.
 */
const WIDTH = 32;
type Branch = (Branch | AssistantContent)[];

function update(branch: Branch, span: number, index: number, block: AssistantContent): Branch {
	const next = branch.slice();
	const slot = Math.floor(index / span);
	next[slot] =
		span === 1 ? copyBlock(block) : update((branch[slot] as Branch) ?? [], span / WIDTH, index % span, block);
	return next;
}

function collect(branch: Branch, span: number, content: AssistantContent[]): void {
	if (span === 1) {
		for (const block of branch) content.push(copyBlock(block as AssistantContent));
	} else {
		for (const child of branch) collect(child as Branch, span / WIDTH, content);
	}
}

function readBlocks(root: Branch, span: number): () => AssistantContent[] {
	let pending = root;
	let content: AssistantContent[] | undefined;
	return () => {
		if (!content) {
			content = [];
			collect(pending, span, content);
			pending = [];
		}
		return content;
	};
}

class StreamingBlocks {
	private source?: AssistantContent[];
	private root: Branch = [];
	private span = 1;
	private length = 0;

	reset(): void {
		if (!this.source) return;
		this.source = undefined;
		this.root = [];
		this.span = 1;
		this.length = 0;
	}

	private append(index: number, block: AssistantContent): void {
		if (index === this.span * WIDTH) {
			this.root = [this.root];
			this.span *= WIDTH;
		}
		this.root = update(this.root, this.span, index, block);
	}

	snapshot(event: Extract<AssistantMessageEvent, { partial: AssistantMessage }>): AssistantMessage {
		const partial = event.partial;
		const source = partial.content;
		if (source.length <= 8 || event.type === "start") {
			this.reset();
			return snapshotAssistant(partial);
		}
		const index = event.contentIndex;
		if (
			source !== this.source ||
			source.length < this.length ||
			source.length > this.length + 1 ||
			(source.length > this.length && index !== this.length) ||
			index < 0 ||
			index >= source.length
		) {
			this.reset();
			this.source = source;
			for (let i = 0; i < source.length; i++) this.append(i, source[i]);
		} else {
			this.append(index, source[index]);
		}
		this.length = source.length;
		const message = { ...partial, usage: { ...partial.usage, cost: { ...partial.usage.cost } } };
		return deferContent(message, readBlocks(this.root, this.span));
	}
}
