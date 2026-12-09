import type { DeltaLaneConfig } from "@octocodeai/octocode-agent-core";
import type { SessionListeners } from "./listeners.ts";

/** What the delta lane reads of a session. */
interface LaneSession {
	readonly agent: {
		hasDeltaListeners(): boolean;
		deltaLane?: DeltaLaneConfig;
	};
	readonly featureHost: { hasUnsampledHandlers(eventType: string): boolean };
}

/**
 * Whether anything reads streaming deltas (`message_update`) one by one: a session listener or an agent listener that
 * did not declare `{ deltas: false }`, or a feature handler of `message_update` not marked `sampled`. While one does, the runtime sends every
 * delta to the host as an event.
 */
export function wantsDeltas(session: LaneSession, listeners: SessionListeners): boolean {
	return (
		listeners.hasDeltaListeners() ||
		session.agent.hasDeltaListeners() ||
		session.featureHost.hasUnsampledHandlers("message_update")
	);
}

/**
 * Offers the runtime a lane for this session's streamed deltas (`lane`, from the application projection that serves
 * them), or withdraws it. The lane is active for a message only while `lane.active()` holds and nothing wants deltas.
 */
export function installDeltaLane(session: LaneSession, lane: DeltaLaneConfig | undefined, wants: () => boolean): void {
	session.agent.deltaLane = lane && { id: lane.id, active: () => lane.active() && !wants() };
}
