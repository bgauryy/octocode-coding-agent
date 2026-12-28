import type { ApplicationAsset } from "@octocodeai/octocode-contracts";
import type { WorkspaceEvent, WorkspaceSnapshot } from "@octocodeai/octocode-contracts/workspace";
import { createStore } from "zustand/vanilla";
import { createSessionDrafts, type SessionDraftStorage } from "./session-drafts.ts";

export type ActivityFilter = "all" | "results" | "tools" | "agents" | "attention";
export interface WorkspaceDraft {
	text: string;
	attachments?: ApplicationAsset[];
	to?: string;
	id: string;
	version?: number;
}
export interface WorkspaceRequest {
	id: string;
	status: "sending" | "pending" | "accepted" | "failed" | "uncertain";
	message: string;
}
interface WorkspaceState {
	drafts: Record<string, WorkspaceDraft>;
	setDraft: (key: string, draft: WorkspaceDraft | null) => void;
	requests: Record<string, WorkspaceRequest>;
	setRequest: (key: string, request: WorkspaceRequest) => void;
	snapshot: WorkspaceSnapshot | null;
	filter: ActivityFilter;
	paused: boolean;
	displayedEvents: WorkspaceEvent[];
	accept: (snapshot: WorkspaceSnapshot) => void;
	setFilter: (filter: ActivityFilter) => void;
	setPaused: (paused: boolean) => void;
}

/** Each browser owns a store; only unsent composer text and mode are retained in this tab. */
export function createWorkspaceStore(storage?: SessionDraftStorage) {
	const sessionDrafts = createSessionDrafts(storage);
	return createStore<WorkspaceState>()((set) => ({
		drafts: sessionDrafts.read(),
		requests: {},
		setRequest: (key, request) => set((state) => ({ requests: retainRequests(state.requests, key, request) })),
		setDraft: (key, draft) => {
			sessionDrafts.write(key, draft);
			set((state) => {
				const drafts = { ...state.drafts };
				if (draft) drafts[key] = draft;
				else delete drafts[key];
				return { drafts };
			});
		},
		snapshot: null,
		filter: "all",
		paused: false,
		displayedEvents: [],
		accept: (snapshot) =>
			set((state) => {
				const changedSession = state.snapshot !== null && state.snapshot.sessionId !== snapshot.sessionId;
				if (changedSession)
					return {
						snapshot,
						drafts: sessionDrafts.read(snapshot.sessionId),
						requests: {},
						paused: false,
						displayedEvents: snapshot.events,
					};
				const sameEvents = state.paused || sameEventRefs(state.displayedEvents, snapshot.events);
				return { snapshot, displayedEvents: state.paused || sameEvents ? state.displayedEvents : snapshot.events };
			}),
		setFilter: (filter) => set({ filter }),
		setPaused: (paused) =>
			set((state) => ({ paused, displayedEvents: paused ? state.displayedEvents : (state.snapshot?.events ?? []) })),
	}));
}

const REQUEST_LIMIT = 100;
/**
 * The requests with `request` written last. Keys name a control and the item version it acted on, so they accumulate
 * as a tab works; past the limit the least recently written go, except a request still being sent, whose control
 * waits for its answer.
 */
function retainRequests(
	requests: Record<string, WorkspaceRequest>,
	key: string,
	request: WorkspaceRequest,
): Record<string, WorkspaceRequest> {
	const next = { ...requests };
	delete next[key];
	next[key] = request;
	let excess = Object.keys(next).length - REQUEST_LIMIT;
	for (const [name, value] of Object.entries(next)) {
		if (excess <= 0) break;
		if (name === key || value.status === "sending") continue;
		delete next[name];
		excess--;
	}
	return next;
}

/**
 * Equal content, compared newest first and element by element. The session interns events, so an unchanged event is
 * the same object and costs one reference check; only a rebuilt event is serialized, and the scan stops at the first
 * difference instead of serializing the whole feed twice.
 */
function sameEventRefs(a: readonly WorkspaceEvent[], b: readonly WorkspaceEvent[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = a.length - 1; i >= 0; i--)
		if (a[i] !== b[i] && JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
	return true;
}

/** Keep transcript order through filtering. The live reply and jump target belong at the bottom. */
export function selectEvents(state: Pick<WorkspaceState, "displayedEvents" | "filter">) {
	return state.displayedEvents.filter(
		(event) =>
			state.filter === "all" ||
			(state.filter === "attention"
				? event.outcome === "failed" ||
					(typeof event.details === "object" &&
						event.details !== null &&
						"status" in event.details &&
						["failed", "error", "blocked"].includes(String(event.details.status)))
				: state.filter === "results"
					? event.type.endsWith(".result")
					: event.type.startsWith(state.filter === "tools" ? "tool." : "agent.")),
	);
}
