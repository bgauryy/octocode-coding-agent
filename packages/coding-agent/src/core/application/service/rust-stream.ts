import { randomUUID } from "node:crypto";
import type {
	ApplicationCommand,
	ApplicationConnection,
	ApplicationCursor,
	ApplicationFrame,
	ApplicationReceipt,
} from "@octocodeai/octocode-contracts";
import type { ApplicationProjection, ProjectionFrame } from "../../rust-core/napi-bridge.ts";
import { DeltaWindow } from "./delta-window.ts";
import { createFrameQueue, markApplicationFrameRedacted } from "./frames.ts";

/**
 * The frames the Rust projection makes, delivered to the views connected to one service. Rust owns the cursor, the
 * replay window, the wire encoding and the redaction; this class owns the queues and sinks of the connected views
 * (deltas of one window join into one frame, and overflow resync, stay here). A frame object keeps the exact line Rust wrote
 * (`markApplicationFrameRedacted`), so sockets send those bytes without encoding them again.
 */
export class RustFrameStream {
	private readonly sinks = new Set<(frame: ApplicationFrame) => void>();
	private readonly closes = new Set<() => void>();
	private readonly projection: ApplicationProjection;
	private readonly window: DeltaWindow;

	/** `onError` hears a failure of a delivery the window's timer made, which no caller is waiting for. */
	constructor(projection: ApplicationProjection, onError: (error: unknown) => void) {
		this.projection = projection;
		this.window = new DeltaWindow(
			(frame) => this.deliver(frame),
			(line) => this.frame(line),
			onError,
		);
	}

	/** Whether a view is connected now. */
	get open(): boolean {
		return this.sinks.size > 0;
	}

	private frame(line: string): ApplicationFrame {
		return markApplicationFrameRedacted(JSON.parse(line) as ApplicationFrame, line);
	}

	private deliver(frame: ApplicationFrame): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot so sinks added during dispatch do not receive this frame
		for (const sink of [...this.sinks]) sink(frame);
	}

	/** Frames Rust made for an event: connected views read them, deltas of one window as one frame. */
	feed(frames: readonly ProjectionFrame[]): void {
		if (this.sinks.size === 0) return;
		for (const frame of frames) this.window.push(frame);
	}

	/** Start a new epoch: connected views must resync. */
	restart(clearWire: boolean): void {
		this.window.flush();
		this.projection.restart(randomUUID(), clearWire);
	}

	resync(reason: "overflow" | "session-changed"): void {
		this.window.flush();
		this.projection.setNow(Date.now());
		const line = this.projection.resync(reason);
		if (line && this.sinks.size > 0) this.deliver(this.frame(line));
	}

	/** A queue that starts with a resume from `cursor` when Rust's replay window still covers it, else a snapshot. */
	connect(cursor: ApplicationCursor | undefined) {
		// What Rust holds now includes the pending deltas: the views already connected get them before the new one starts.
		this.window.flush();
		const connection = createFrameQueue(
			() => {
				// The queue belongs to a connected view, so Rust has a view to tell.
				const line = this.projection.resync("overflow");
				if (!line) throw new Error("Overflow of a connection no view is counted for");
				return this.frame(line);
			},
			() => {
				this.closes.delete(connection.close);
				this.sinks.delete(connection.push);
				this.window.flush();
				this.projection.disconnect();
			},
		);
		const { push, close } = connection;
		this.projection.setNow(Date.now());
		for (const line of this.projection.connect(cursor ? JSON.stringify(cursor) : undefined)) push(this.frame(line));
		this.sinks.add(push);
		this.closes.add(close);
		return connection;
	}

	openConnection(options: {
		cursor?: ApplicationCursor;
		isCurrentSession: () => boolean;
		execute: (command: ApplicationCommand) => Promise<ApplicationReceipt>;
	}): ApplicationConnection {
		const connection = this.connect(options.cursor);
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
		this.window.dispose();
		this.sinks.clear();
	}
}
