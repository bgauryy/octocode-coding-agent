import {
	APPLICATION_PROTOCOL_VERSION,
	type ApplicationCommand,
	type ApplicationConnection,
	type ApplicationCursor,
	type ApplicationFrame,
	type ApplicationReceipt,
} from "@octocodeai/octocode-contracts";
import {
	isDeltaFrame,
	isEncodedApplicationFrame,
	joinDeltaFrame,
	markApplicationFrameRedacted,
} from "../../core/application/service/frames.ts";

/** Frames a slow tab may leave unread before its stream is replaced by one resync. */
export const STREAM_QUEUE_FRAMES = 512;
/** Bytes a slow tab may leave unread (the sum of its queued frames' lines) before the same happens. */
export const STREAM_QUEUE_BYTES = 8 * 1024 * 1024;

function compactEntries(entries: Array<{ frame: ApplicationFrame; bytes: number }>): {
	queue: Array<{ frame: ApplicationFrame; bytes: number }>;
	bytes: number;
} {
	const compacted: Array<{ frame: ApplicationFrame; bytes: number }> = [];
	let total = 0;
	for (const entry of entries) {
		const prev = compacted.at(-1);
		if (prev && isDeltaFrame(prev.frame) && isDeltaFrame(entry.frame)) {
			const joined = joinDeltaFrame(prev.frame, entry.frame);
			if (joined) {
				if (isEncodedApplicationFrame(prev.frame) && isEncodedApplicationFrame(entry.frame))
					markApplicationFrameRedacted(joined);
				const bytes = Buffer.byteLength(JSON.stringify(joined));
				total = total - prev.bytes + bytes;
				compacted[compacted.length - 1] = { frame: joined, bytes };
				continue;
			}
		}
		compacted.push(entry);
		total += entry.bytes;
	}
	return { queue: compacted, bytes: total };
}

/** A frame stream bounded at `STREAM_QUEUE_FRAMES` frames and `STREAM_QUEUE_BYTES` bytes: past either the backlog is dropped and the tab resynchronizes. */
export class FrameStream implements ApplicationConnection {
	private queue: Array<{ frame: ApplicationFrame; bytes: number }> = [];
	private queuedBytes = 0;
	private waiter: (() => void) | undefined;
	private ended = false;
	private cursor: ApplicationCursor;
	private readonly release: (stream: FrameStream, remoteStillOpen: boolean) => void;
	private readonly run: (command: ApplicationCommand) => Promise<ApplicationReceipt>;
	constructor(
		cursor: ApplicationCursor,
		release: (stream: FrameStream, remoteStillOpen: boolean) => void,
		run: (command: ApplicationCommand) => Promise<ApplicationReceipt>,
	) {
		this.cursor = cursor;
		this.release = release;
		this.run = run;
	}

	push(frame: ApplicationFrame, bytes: number): void {
		if (this.ended) return;
		const next = (frame as { cursor?: ApplicationCursor }).cursor;
		if (next) this.cursor = next;
		if (this.queuedBytes + bytes > STREAM_QUEUE_BYTES) return this.overflow();
		if (this.queue.length >= STREAM_QUEUE_FRAMES) {
			const compacted = compactEntries([...this.queue, { frame, bytes }]);
			if (compacted.queue.length <= STREAM_QUEUE_FRAMES && compacted.bytes <= STREAM_QUEUE_BYTES) {
				this.queue = compacted.queue;
				this.queuedBytes = compacted.bytes;
				this.wake();
				return;
			}
			return this.overflow();
		}
		this.queue.push({ frame, bytes });
		this.queuedBytes += bytes;
		this.wake();
	}

	/** Drops what is queued, leaves one resync and releases the remote stream; only this stream is affected. */
	overflow(): void {
		this.queue.length = 0;
		this.queuedBytes = 0;
		this.resync("overflow");
		this.release(this, true);
	}

	/** Ends the stream after the frames already queued, with one resync first when `reason` is given. */
	resync(reason: "overflow" | "session-changed"): void {
		if (this.ended) return;
		this.queue.push({
			frame: {
				protocolVersion: APPLICATION_PROTOCOL_VERSION,
				cursor: this.cursor,
				at: Date.now(),
				type: "resync",
				reason,
			},
			bytes: 0,
		});
		this.end();
	}

	end(): void {
		this.ended = true;
		this.wake();
	}

	private wake(): void {
		const waiter = this.waiter;
		this.waiter = undefined;
		waiter?.();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<ApplicationFrame> {
		for (;;) {
			const next = this.queue.shift();
			if (next) {
				this.queuedBytes -= next.bytes;
				yield next.frame;
			} else if (this.ended) return;
			else await new Promise<void>((resolve) => (this.waiter = resolve));
		}
	}

	execute(command: ApplicationCommand): Promise<ApplicationReceipt> {
		return this.run(command);
	}

	close(): void {
		if (this.ended) return;
		this.queue.length = 0;
		this.queuedBytes = 0;
		this.end();
		this.release(this, true);
	}
}
