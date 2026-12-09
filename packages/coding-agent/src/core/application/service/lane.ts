import { randomUUID } from "node:crypto";
import type { DeltaLaneConfig } from "@octocodeai/octocode-agent-core";
import type { ApplicationProjection, ProjectionStep } from "../../rust-core/napi-bridge.ts";

/** A step that made nothing: feeding it drains the lane (the host's `feedStep` drains before each step). */
export const emptyStep = (): ProjectionStep => ({ frames: [], events: [], runId: undefined });

/** What the lane asks of the session it serves. */
interface LaneSession {
	setDeltaLane?: (lane: DeltaLaneConfig | undefined) => void;
}

/**
 * The delta lane of one projection: while it is open, the Rust runtime applies a streamed message's text and thinking
 * deltas to the projection inside the addon (nothing crosses per delta) and calls `ready` when frames are waiting. The
 * lane is offered to the session, which keeps it off while anything reads deltas one by one (a listener that did not
 * declare `{ deltas: false }`, an extension handler of `message_update`).
 */
export class ProjectionLane {
	private readonly projection: ApplicationProjection;
	private readonly session: LaneSession;
	private readonly ready: () => void;
	private readonly id = `lane-${randomUUID()}`;
	private opened = false;

	constructor(projection: ApplicationProjection, session: LaneSession, ready: () => void) {
		this.projection = projection;
		this.session = session;
		this.ready = ready;
	}

	open(): void {
		if (this.opened || !this.session.setDeltaLane || !this.projection.openLane) return;
		this.opened = true;
		this.projection.openLane(this.id, this.ready);
		this.session.setDeltaLane({ id: this.id, active: () => this.opened });
	}

	close(): void {
		if (!this.opened) return;
		this.opened = false;
		this.session.setDeltaLane?.(undefined);
		this.projection.closeLane?.();
	}

	/** What the runtime applied since the last drain; read before any other event is projected, so the order holds. */
	drain(): ProjectionStep | undefined {
		return this.opened ? this.projection.drainLane?.() : undefined;
	}
}
