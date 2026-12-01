import type {
	ApplicationConnection,
	ApplicationCursor,
	ApplicationFrame,
	ApplicationPort,
} from "@octocodeai/octocode-contracts";
import { ApplicationStream } from "@octocodeai/octocode-projections";
import {
	cacheApplicationFrame,
	createApplicationFrame,
	createFrameQueue,
	ReplayBuffer,
} from "../../core/application/service/frames.ts";

/**
 * Multiplexes one upstream `application.connect` stream across all open browser tabs of an attached session. Opens the
 * upstream stream only when the first tab joins, and closes it as soon as the last tab leaves so a terminal session
 * with zero open browser tabs pays zero frame-stream overhead.
 */
export class SharedSessionStream {
	private readonly projection = new ApplicationStream();
	private readonly replay = new ReplayBuffer();
	private readonly sinks = new Set<{ push: (frame: ApplicationFrame) => void; close: () => void }>();
	private upstream?: ApplicationConnection;
	private readonly port: ApplicationPort;
	private readonly sessionId: string;

	constructor(port: ApplicationPort, sessionId: string) {
		this.port = port;
		this.sessionId = sessionId;
	}

	connect(options?: { sessionId?: string; cursor?: ApplicationCursor }): ApplicationConnection {
		if (options?.sessionId && options.sessionId !== this.sessionId) throw new Error("Session changed");
		// If an active upstream resumed from a cursor without a snapshot and a second tab joins, fall back to a direct
		// connection for that tab unless our local projection already holds a synchronized snapshot.
		if (this.upstream && (!this.projection.snapshot || !this.projection.cursor)) return this.port.connect(options);

		const entry = {
			push: (_frame: ApplicationFrame) => {},
			close: () => {},
		};
		const fallbackCursor = () =>
			this.projection.cursor ?? options?.cursor ?? { sessionId: this.sessionId, epoch: "", sequence: 0 };
		const queue = createFrameQueue(
			() => createApplicationFrame(fallbackCursor(), { type: "resync", reason: "overflow" }),
			() => {
				this.sinks.delete(entry);
				if (this.sinks.size === 0) this.stopUpstream();
			},
		);
		entry.push = queue.push;
		entry.close = queue.close;

		if (!this.upstream) {
			this.sinks.add(entry);
			this.startUpstream(options?.cursor);
		} else {
			const current = this.projection.cursor!;
			const cursor = options?.cursor;
			if (
				cursor &&
				cursor.sessionId === current.sessionId &&
				cursor.epoch === current.epoch &&
				cursor.sequence <= current.sequence &&
				cursor.sequence >= (this.replay.frames[0]?.cursor.sequence ?? current.sequence + 1) - 1
			) {
				queue.push(createApplicationFrame({ ...cursor }, { type: "resumed" }));
				for (const frame of this.replay.frames) if (frame.cursor.sequence > cursor.sequence) queue.push(frame);
			} else {
				queue.push(createApplicationFrame({ ...current }, { type: "snapshot", snapshot: this.projection.snapshot! }));
			}
			this.sinks.add(entry);
		}

		return {
			[Symbol.asyncIterator]: () => queue.iterator,
			close: queue.close,
			execute: (command) =>
				queue.isClosed() ? Promise.reject(new Error("Connection closed")) : this.port.execute(command),
		};
	}

	private startUpstream(cursor?: ApplicationCursor): void {
		this.projection.cursor = undefined;
		this.projection.snapshot = undefined;
		this.replay.clear();
		const connection = this.port.connect({ sessionId: this.sessionId, ...(cursor ? { cursor } : {}) });
		this.upstream = connection;
		void (async () => {
			try {
				for await (const raw of connection) {
					if (this.upstream !== connection) break;
					const frame = cacheApplicationFrame(raw);
					const outcome = this.projection.accept(frame);
					if (outcome === "applied" && frame.type === "event") this.replay.push(frame);
					else if (frame.type === "snapshot") this.replay.clear();
					for (const sink of Array.from(this.sinks)) sink.push(frame);
					if (frame.type === "resync") break;
				}
			} catch {
				const cursorFallback = this.projection.cursor ?? { sessionId: this.sessionId, epoch: "", sequence: 0 };
				const resync = createApplicationFrame(cursorFallback, { type: "resync", reason: "session-changed" });
				for (const sink of Array.from(this.sinks)) sink.push(resync);
			} finally {
				if (this.upstream === connection) {
					this.upstream = undefined;
					this.projection.cursor = undefined;
					this.projection.snapshot = undefined;
					this.replay.clear();
					connection.close();
					for (const sink of Array.from(this.sinks)) sink.close();
				}
			}
		})();
	}

	private stopUpstream(): void {
		const current = this.upstream;
		this.upstream = undefined;
		this.projection.cursor = undefined;
		this.projection.snapshot = undefined;
		this.replay.clear();
		current?.close();
	}

	close(): void {
		this.stopUpstream();
		for (const sink of Array.from(this.sinks)) sink.close();
		this.sinks.clear();
	}
}
