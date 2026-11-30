import { createStore } from "zustand/vanilla";
import type { WorkspaceEvent } from "@octocodeai/octocode-contracts/workspace";

interface WorkspaceRuntimeState {
	sessionId: string | undefined;
	sequence: number;
	events: readonly WorkspaceEvent[];
}

const EVENT_LIMIT = 200;
const BYTE_LIMIT = 262144;

/** Feature-scoped activity, including SDK hosts that have no application session attached. */
export function createWorkspaceRuntimeState() {
	return createStore<WorkspaceRuntimeState>()(() => ({ sessionId: undefined, sequence: 0, events: [] }));
}

/** Each event's JSON length, measured once: events are never changed after they are appended. */
const sizes = new WeakMap<WorkspaceEvent, number>();
function size(event: WorkspaceEvent): number {
	let value = sizes.get(event);
	if (value === undefined) {
		value = JSON.stringify(event).length;
		sizes.set(event, value);
	}
	return value;
}

/** The JSON length of a non-empty list (its events, a comma between them and the brackets), by list. */
const lengths = new WeakMap<readonly WorkspaceEvent[], number>();
function listLength(events: readonly WorkspaceEvent[]): number {
	let value = lengths.get(events);
	if (value === undefined) {
		value = events.reduce((sum, event) => sum + size(event) + 1, 1);
		lengths.set(events, value);
	}
	return value;
}

/**
 * Append an event, then drop the oldest past 200 events or 256 KiB of JSON; a single larger event stays. Sizes are kept
 * per event, so an append serializes only the new event, however long the list.
 */
export function appendWorkspaceEvent(
	store: ReturnType<typeof createWorkspaceRuntimeState>,
	input: Omit<WorkspaceEvent, "id">,
): void {
	store.setState((state) => {
		const sequence = state.sequence + 1;
		const event = { ...input, id: sequence };
		let events = [...state.events, event];
		let bytes = listLength(state.events) + size(event) + 1;
		let drop = 0;
		while (events.length - drop > EVENT_LIMIT || (events.length - drop > 1 && bytes > BYTE_LIMIT))
			bytes -= size(events[drop++]) + 1;
		if (drop) events = events.slice(drop);
		lengths.set(events, bytes);
		return { sequence, events };
	});
}
