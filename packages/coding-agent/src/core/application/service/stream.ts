import { randomUUID } from "node:crypto";
import type {
	ApplicationCommand,
	ApplicationConnection,
	ApplicationCursor,
	ApplicationEvent,
	ApplicationFrame,
	ApplicationReceipt,
	ApplicationSnapshot,
} from "@octocodeai/octocode-contracts";
import { createApplicationFrame, createFrameQueue, ReplayBuffer, type ApplicationFramePayload } from "./frames.ts";
import { ApplicationWire, type StreamHint } from "./wire.ts";

/** The frames one application service broadcasts: cursor (epoch and sequence), the replay buffer it fills, wire encoding and connected sinks. */
export class ApplicationFrameStream {
	private epoch = randomUUID();
	private sequence = 0;
	private readonly sinks = new Set<(frame: ApplicationFrame) => void>();
	private readonly closes = new Set<() => void>();
	private readonly wire = new ApplicationWire();
	/** Whether a view connected in this epoch: until one does (or one of an earlier epoch is still open), no view needs frames. */
	private connected = false;
	/** Sequence when the last sink closed; once 200 events pass with 0 sinks, no disconnected cursor can resume anyway. */
	private disconnectedAtSequence?: number;

	private readonly sessionId: () => string;
	private readonly replay: ReplayBuffer;

	constructor(sessionId: () => string, replay: ReplayBuffer = new ReplayBuffer()) {
		this.sessionId = sessionId;
		this.replay = replay;
	}

	private cursor(): ApplicationCursor {
		return { sessionId: this.sessionId(), epoch: this.epoch, sequence: this.sequence };
	}

	/** Whether a view is connected now. */
	get open(): boolean {
		return this.sinks.size > 0;
	}

	frame(payload: ApplicationFramePayload): ApplicationFrame {
		return createApplicationFrame(this.cursor(), payload);
	}

	/** Start a new epoch: connected views must resync. `clearWire` also forgets the wire encoder's streamed state. */
	restart(clearWire: boolean): void {
		this.epoch = randomUUID();
		this.sequence = 0;
		this.replay.clear();
		this.connected = false;
		this.disconnectedAtSequence = undefined;
		if (clearWire) this.wire.clear();
	}

	resync(reason: "overflow" | "session-changed"): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot so sinks added during dispatch do not receive this frame
		for (const sink of [...this.sinks]) sink(this.frame({ type: "resync", reason }));
	}

	// A streamed delta that releases nothing yet becomes no frame and uses no sequence. While no view is open and none
	// connected in this epoch (or the replay window since the last view left has already rolled over), no cursor can
	// resume: events are counted but nothing is redacted, encoded or kept for replay, and a view starts from a snapshot.
	emit(event: ApplicationEvent, hint?: StreamHint): void {
		if (
			this.sinks.size === 0 &&
			this.disconnectedAtSequence !== undefined &&
			this.sequence - this.disconnectedAtSequence >= 200
		) {
			this.connected = false;
			this.disconnectedAtSequence = undefined;
			this.replay.clear();
		}
		if (!this.connected && this.sinks.size === 0) {
			if (this.wire.follow(event, hint)) this.sequence++;
			return;
		}
		const wired = this.wire.event(event, hint);
		if (!wired) return;
		this.sequence++;
		const frame = this.frame({ type: "event", event: wired });
		this.replay.push(frame);
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot so sinks added during dispatch do not receive this frame
		for (const sink of [...this.sinks]) sink(frame);
	}

	/** A queue that starts with a resume from `cursor` when the replay buffer still covers it, else with `snapshot`. */
	connect(cursor: ApplicationCursor | undefined, snapshot: () => ApplicationSnapshot) {
		const connection = createFrameQueue(
			() => this.frame({ type: "resync", reason: "overflow" }),
			() => {
				this.closes.delete(connection.close);
				this.sinks.delete(connection.push);
				if (this.sinks.size === 0) this.disconnectedAtSequence = this.sequence;
			},
		);
		const { push, close } = connection;
		this.connected = true;
		this.disconnectedAtSequence = undefined;
		if (
			cursor &&
			cursor.sessionId === this.sessionId() &&
			cursor.epoch === this.epoch &&
			cursor.sequence <= this.sequence &&
			cursor.sequence >= (this.replay.frames[0]?.cursor.sequence ?? this.sequence + 1) - 1
		) {
			push({ ...this.frame({ type: "resumed" }), cursor: { ...cursor } });
			for (const frame of this.replay.frames) if (frame.cursor.sequence > cursor.sequence) push(frame);
		} else push(this.frame({ type: "snapshot", snapshot: this.wire.snapshot(snapshot()) }));
		this.sinks.add(push);
		this.closes.add(close);
		return connection;
	}

	openConnection(options: {
		cursor?: ApplicationCursor;
		snapshot: () => ApplicationSnapshot;
		isCurrentSession: () => boolean;
		execute: (command: ApplicationCommand) => Promise<ApplicationReceipt>;
	}): ApplicationConnection {
		const connection = this.connect(options.cursor, options.snapshot);
		const { close } = connection;
		return {
			[Symbol.asyncIterator]: () => connection.iterator,
			close,
			execute: (command) => {
				if (connection.isClosed() || !options.isCurrentSession())
					return Promise.reject(new Error("Connection closed or session changed"));
				return options.execute(command);
			},
		};
	}

	closeConnections(): void {
		for (const close of this.closes) close();
	}

	clear(): void {
		this.sinks.clear();
		this.replay.clear();
		this.connected = false;
		this.disconnectedAtSequence = undefined;
		this.wire.clear();
	}
}
