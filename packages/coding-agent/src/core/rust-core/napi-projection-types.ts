/** One frame of a step: the encoded line a view reads, and what is known of it without parsing it. */
export interface ProjectionFrame {
	line: string;
	/** The frame's type, or `delta` for a `message.delta` that only appends `delta` to block `block` of `messageId`. */
	kind: "snapshot" | "resumed" | "resync" | "event" | "delta";
	/** The cursor's sequence; 0 when the line could not be read. */
	sequence: number;
	messageId?: string | null;
	block?: number | null;
	delta?: string | null;
	/** An append whose block also names the asset of the whole text (`block.full`). */
	hasFull?: boolean;
}

/** What one session event produced in the Rust application projection (`ApplicationProjection.receive`). */
export interface ProjectionStep {
	/** The frames a connected view reads, in order. */
	frames: ProjectionFrame[];
	/** The events in-process listeners read, as JSON text, in order. */
	events: string[];
	/** The run in progress after the step; nothing between runs. */
	runId?: string | null;
}

/**
 * The output projector for the Rust projection: the result or custom message `owner` made, as JSON, in; JSON out:
 * `{"text": ...}` for the text that stands for it, `{"error": ...}` when the projector threw, or nothing when no
 * projector claims it.
 */
export type ProjectionProjector = (owner: string, value: string) => string | null | undefined;

/**
 * A tool's own `display()` for the Rust projection: JSON of `{ toolName, args, result?, status }` in; the display as
 * JSON, `{"error": String(error)}` when it threw, or nothing when the tool has none.
 */
export type ProjectionDisplay = (toolName: string, input: string) => string | null | undefined;

/**
 * The application projection of one session (`crates/octocode-core-napi/src/application_projection.rs`). Events and
 * messages are the host's own, as JSON text. A refusal's message starts `unported: `: the port does not show that yet.
 */
export interface ApplicationProjection {
	/** Sets the host clock (`Date.now()`) used for subsequent frames and activities. */
	setNow(nowMs?: number | null): void;
	/** The session's saved messages (a JSON array), shown as ended before any view connects. */
	hydrate(messages: string, display?: ProjectionDisplay, project?: ProjectionProjector): void;
	receive(event: string, display?: ProjectionDisplay, project?: ProjectionProjector): ProjectionStep;
	/** The frames a view starts with: after the cursor (JSON text) it resumes from, else a snapshot. */
	connect(cursor?: string): string[];
	snapshot(): string;
	/** An event only the host can know (a fact, a notice, a warning), as JSON text. */
	publish(event: string): ProjectionStep;
	/** A notice the session's UI showed; an identical one within ten seconds makes no event. */
	notice(text: string, level: "info" | "warning" | "error", topic?: string): ProjectionStep;
	/** The warnings list moved to `revision`. */
	warningsChanged(revision: number): ProjectionStep;
	/** A user command starts under execution id `id`; with `announce` its first output activity is published, else it is only recorded. */
	shellStarted(id: string, command: string, excludeFromContext: boolean, announce: boolean): ProjectionStep;
	/** User command `id` ended; `hasResult` says it produced one (`exitCode` absent when it has no code). */
	shellEnded(id: string, hasResult: boolean, exitCode: number | null | undefined, cancelled: boolean): ProjectionStep;
	/**
	 * Catches the projection up with the session: its context `messages` and `branch` (JSON text arrays). A context
	 * that only grew shows the new messages; anything else (another session, navigation, an edit, compaction) rebuilds
	 * under a new epoch, sends open views a `resync` frame and then a `session.reset` event. `following` is false before
	 * the first observer. The host publishes the session's facts afterwards.
	 */
	syncContext(
		sessionId: string,
		messages: string,
		branch: string,
		following: boolean,
		display?: ProjectionDisplay | null,
		project?: ProjectionProjector | null,
	): ProjectionStep;
	/**
	 * A session message as the application shows it (JSON text), as `ApplicationService.normalizeMessage`: named `id`,
	 * else as the same content was named before (a message the transcript showed keeps its id), else by the next ordinal.
	 */
	normalize(
		message: string,
		id?: string | null,
		display?: ProjectionDisplay | null,
		project?: ProjectionProjector | null,
	): string;
	/** An output projector was registered (true) or removed: results are shown through it from now on. */
	setProjecting(projecting: boolean): void;
	/** Shows every message and tool again with the projector as it is now; the caller then restarts the epoch and resyncs. */
	reproject(display?: ProjectionDisplay | null, project?: ProjectionProjector | null): void;
	/** Sets the lifecycle facts an event (JSON text) carries without publishing it. */
	accept(event: string): void;
	/** Starts the projection over; a `sessionId` says a new session (facts, receipts and errors go too). */
	reset(sessionId?: string | null): void;
	/** Forgets the activities (a new session). */
	clearActivities(): void;
	/**
	 * One page of history (JSON text: messages, their tools, then activities), newest last, before the cursors given.
	 * `limit` is clamped to 1..100 (50 when absent). A cursor this session does not hold throws the text
	 * `ApplicationService.history` throws.
	 */
	history(before?: string | null, activityBefore?: string | null, limit?: number | null): string;
	/** The descriptor (JSON text) of display asset `id`; undefined for an id this projection did not mint. */
	asset(id: string): string | null | undefined;
	/** The payload (JSON text: `asset`, `encoding`, `data`) of display asset `id`. */
	assetPayload(id: string): string | null | undefined;
	/** An image the user attached (base64); returns the asset descriptor as JSON text, throws the refusal text. */
	uploadAsset(mimeType: string, data: string, name?: string | null): string;
	/** Whether in-process listeners read the events a step returns; none, and the events are not built. */
	listen(listening: boolean): void;
	/** Opens delta lane `id` (see `HostTurns.deltaLane`); `ready` is called when the lane made frames to `drainLane`. */
	openLane?(id: string, ready: () => void): void;
	closeLane?(): void;
	/** What the runtime applied through the lane since the last drain; throws what the projection refused. */
	drainLane?(): ProjectionStep;
	/** A view left (`connect` counted it). */
	disconnect(): void;
	/** Starts a new epoch: no earlier cursor resumes. `clearWire` also forgets the streamed messages views followed. */
	restart(epoch: string, clearWire: boolean): void;
	/** The frame telling open views to start again from a snapshot; nothing when no view is open. */
	resync(reason: "overflow" | "session-changed"): string | null | undefined;
}
