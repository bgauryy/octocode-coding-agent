import {
	APPLICATION_PROTOCOL_VERSION,
	type ApplicationCursor,
	type ApplicationFrame,
} from "@octocodeai/octocode-contracts";
import { redactData } from "@octocodeai/octocode-common/sanitize";

export type ApplicationFramePayload =
	| Omit<Extract<ApplicationFrame, { type: "snapshot" }>, "protocolVersion" | "cursor" | "at">
	| Omit<Extract<ApplicationFrame, { type: "event" }>, "protocolVersion" | "cursor" | "at">
	| { type: "resumed" }
	| { type: "resync"; reason: "overflow" | "session-changed" };

/** The JSON of each frame this module created: encoded once, shared by the replay buffer, queues and sockets. */
const encoded = new WeakMap<ApplicationFrame, string>();

/**
 * A frame from a payload the wire layer already redacted (`ApplicationWire`), encoded once. Frames are immutable once
 * created: derive a new one rather than changing it.
 */
export function createApplicationFrame(cursor: ApplicationCursor, payload: ApplicationFramePayload): ApplicationFrame {
	const frame = {
		protocolVersion: APPLICATION_PROTOCOL_VERSION,
		cursor,
		at: Date.now(),
		...payload,
	} as ApplicationFrame;
	encoded.set(frame, JSON.stringify(frame));
	return frame;
}

/**
 * The JSON of a frame, redacted. A frame this process created is redacted and encoded already; any other (one relayed
 * from another process) is redacted here.
 */
export function encodeApplicationFrame(frame: ApplicationFrame): string {
	const existing = encoded.get(frame);
	if (existing !== undefined) return existing;
	const safe = redactData(frame);
	const json = JSON.stringify(safe);
	encoded.set(safe, json);
	return json;
}

/** Whether `frame` was created, redacted, by this process (or verified redacted on an authenticated attach stream). */
export function isEncodedApplicationFrame(frame: ApplicationFrame): boolean {
	return encoded.has(frame);
}

/** Record an already-redacted frame so downstream relays and sockets do not redact or stringify it again. */
export function markApplicationFrameRedacted<T extends ApplicationFrame>(frame: T, json?: string): T {
	if (!encoded.has(frame)) encoded.set(frame, json ?? JSON.stringify(frame));
	return frame;
}

/** Redact an untrusted/relayed frame once and memoize its serialized JSON so later sends reuse it. */
export function cacheApplicationFrame(frame: ApplicationFrame): ApplicationFrame {
	if (encoded.has(frame)) return frame;
	const safe = redactData(frame);
	encoded.set(safe, JSON.stringify(safe));
	return safe;
}

type EventFrame = Extract<ApplicationFrame, { type: "event" }>;
export type DeltaFrame = EventFrame & { event: Extract<EventFrame["event"], { type: "message.delta" }> };

export function isDeltaFrame(frame: ApplicationFrame | undefined): frame is DeltaFrame {
	return frame?.type === "event" && frame.event.type === "message.delta";
}

/**
 * Joins `next` onto `pending` when both update the same message (and block, for append-only deltas). Undefined when
 * they belong to different messages or blocks.
 */
export function joinDeltaFrame(pending: DeltaFrame, next: DeltaFrame): DeltaFrame | undefined {
	if (pending.event.messageId !== next.event.messageId) return undefined;
	const fromSequence = pending.fromSequence ?? pending.cursor.sequence;
	if (!next.event.block) return { ...next, fromSequence };
	if (!pending.event.block || pending.event.block.index !== next.event.block.index) return undefined;
	const full = next.event.block.full ?? pending.event.block.full;
	return {
		...next,
		fromSequence,
		event: {
			...next.event,
			delta: pending.event.delta + next.event.delta,
			block: { ...pending.event.block, ...(full ? { full } : {}) },
		},
	};
}

/**
 * A run of consecutive deltas of one message (and block, for append-only deltas) joined into one frame. The pieces are
 * kept apart and joined once by `frame()`, so a run of k deltas costs one join and one encoding, not k.
 */
class DeltaRun {
	private readonly first: DeltaFrame;
	private last: DeltaFrame;
	private readonly pieces: string[];
	private full: NonNullable<DeltaFrame["event"]["block"]>["full"];
	/** A replacement delta carries the whole text: it owns the run's result and nothing appends to it after. */
	private replaced: boolean;
	private count = 1;

	constructor(frame: DeltaFrame) {
		this.first = frame;
		this.last = frame;
		this.pieces = [frame.event.delta];
		this.full = frame.event.block?.full;
		this.replaced = !frame.event.block;
	}

	/** Whether the run holds more than the frame it started with. */
	get joined(): boolean {
		return this.count > 1;
	}

	/** Takes `next` into the run; false (the run unchanged) when it belongs to another message or block. */
	add(next: DeltaFrame): boolean {
		if (this.first.event.messageId !== next.event.messageId) return false;
		if (next.event.block) {
			if (this.replaced || this.first.event.block?.index !== next.event.block.index) return false;
			this.pieces.push(next.event.delta);
			this.full = next.event.block.full ?? this.full;
		} else {
			this.replaced = true;
		}
		this.last = next;
		this.count++;
		return true;
	}

	/** The run as one frame: the first delta's `fromSequence` through the last one's cursor. */
	frame(): DeltaFrame {
		if (this.count === 1) return this.first;
		const fromSequence = this.first.fromSequence ?? this.first.cursor.sequence;
		const { block } = this.first.event;
		if (this.replaced || !block) return { ...this.last, fromSequence };
		return {
			...this.last,
			fromSequence,
			event: {
				...this.last.event,
				delta: this.pieces.join(""),
				block: { ...block, ...(this.full ? { full: this.full } : {}) },
			},
		};
	}
}

/** The frame a run made: redacted again when joined (a secret may span pieces), then encoded once. */
function finishDeltaRun(run: DeltaRun): ApplicationFrame {
	const frame = run.frame();
	return run.joined ? cacheApplicationFrame(frame) : frame;
}

function compactQueuedDeltas(entries: { frame: ApplicationFrame; size: number }[]): {
	queue: { frame: ApplicationFrame; size: number }[];
	bytes: number;
} {
	const compacted: { frame: ApplicationFrame; size: number }[] = [];
	let total = 0;
	let run: DeltaRun | undefined;
	let single: { frame: ApplicationFrame; size: number } | undefined;
	const settle = () => {
		if (!run) return;
		if (run.joined) {
			const frame = finishDeltaRun(run);
			const size = encodeApplicationFrame(frame).length;
			compacted.push({ frame, size });
			total += size;
		} else if (single) {
			compacted.push(single);
			total += single.size;
		}
		run = undefined;
		single = undefined;
	};
	for (const entry of entries) {
		if (isDeltaFrame(entry.frame)) {
			if (run?.add(entry.frame)) continue;
			settle();
			run = new DeltaRun(entry.frame);
			single = entry;
			continue;
		}
		settle();
		compacted.push(entry);
		total += entry.size;
	}
	settle();
	return { queue: compacted, bytes: total };
}

/** Event frames kept for reconnecting views: at most 200 within 256 KB, measured by their encoded length. */
export class ReplayBuffer {
	frames: ApplicationFrame[] = [];
	private sizes: number[] = [];
	private chars = 0;

	push(frame: ApplicationFrame): void {
		const size = encodeApplicationFrame(frame).length;
		this.frames.push(frame);
		this.sizes.push(size);
		this.chars += size;
		// The length the encoded array would have: the frames, their commas and the brackets.
		while (this.frames.length > 200 || 2 + this.chars + Math.max(this.frames.length - 1, 0) > 262144) {
			this.frames.shift();
			this.chars -= this.sizes.shift()!;
		}
	}

	clear(): void {
		this.frames = [];
		this.sizes = [];
		this.chars = 0;
	}
}

/**
 * The frame queue of one connection. A full queue is replaced by one resync frame and drops frames until the next
 * resync; `onClose` runs first when the connection closes.
 */
export function createFrameQueue(
	overflowFrame: () => ApplicationFrame,
	onClose: () => void,
): {
	push: (frame: ApplicationFrame) => void;
	/** Ends upstream production while allowing already-queued frames (such as `resync`) to drain first. */
	end: () => void;
	close: () => void;
	isClosed: () => boolean;
	iterator: AsyncIterator<ApplicationFrame>;
} {
	let closed = false;
	let closedNotified = false;
	let overflowed = false;
	let queue: { frame: ApplicationFrame; size: number }[] = [];
	let bytes = 0;
	let waiting: ((result: IteratorResult<ApplicationFrame>) => void) | undefined;
	const notifyClose = () => {
		if (closedNotified) return;
		closedNotified = true;
		onClose();
	};
	const push = (frame: ApplicationFrame) => {
		if (closed) return;
		if (frame.type === "resync") {
			queue = [];
			bytes = 0;
			overflowed = false;
		}
		if (overflowed) return;
		if (waiting) {
			const resolve = waiting;
			waiting = undefined;
			resolve({ value: frame, done: false });
			return;
		}
		// A snapshot is the connection's whole state, not backlog behind a slow reader: its size never counts against the
		// bound, or a long session's snapshot could never reach a page and every reconnect would end in a resync.
		const size = frame.type === "snapshot" ? 0 : encodeApplicationFrame(frame).length;
		if (queue.length >= 200 || bytes + size > 262144) {
			const compacted = compactQueuedDeltas([...queue, { frame, size }]);
			if (compacted.queue.length <= 200 && compacted.bytes <= 262144) {
				queue = compacted.queue;
				bytes = compacted.bytes;
				return;
			}
			overflowed = true;
			const resync = overflowFrame();
			queue = [{ frame: resync, size: encodeApplicationFrame(resync).length }];
			bytes = queue[0].size;
			return;
		}
		queue.push({ frame, size });
		bytes += size;
	};
	const end = () => {
		if (closed) return;
		closed = true;
		notifyClose();
		if (queue.length === 0) {
			waiting?.({ value: undefined, done: true });
			waiting = undefined;
		}
	};
	const close = () => {
		closed = true;
		notifyClose();
		queue = [];
		bytes = 0;
		waiting?.({ value: undefined, done: true });
		waiting = undefined;
	};
	const iterator: AsyncIterator<ApplicationFrame> = {
		next: () => {
			const entry = queue.shift();
			if (entry) {
				bytes -= entry.size;
				return Promise.resolve({ value: entry.frame, done: false });
			}
			if (closed) return Promise.resolve({ value: undefined, done: true });
			if (waiting) return Promise.reject(new Error("Concurrent stream reads are unsupported"));
			return new Promise((resolve) => {
				waiting = resolve;
			});
		},
		return: async () => {
			close();
			return { value: undefined, done: true };
		},
	};
	return { push, end, close, isClosed: () => closed, iterator };
}
