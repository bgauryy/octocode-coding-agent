import { createStore, type StoreApi } from "zustand/vanilla";
import type {
	ApplicationActivity,
	ApplicationAwaiting,
	ApplicationError,
	ApplicationEvent,
	ApplicationMessage,
	ApplicationPhase,
	ApplicationReceipt,
	ApplicationTool,
	ApplicationSnapshot,
} from "@octocodeai/octocode-contracts";

/** Host-owned interface data. Engine context and resource handles stay with their execution owners. */
export interface ApplicationRuntimeState {
	revision: number;
	sessionId: string;
	model?: ApplicationSnapshot["model"];
	/** The session's spend, quota windows and the models `setModel` accepts, as last published. */
	usage?: ApplicationSnapshot["usage"];
	quota?: ApplicationSnapshot["quota"];
	models?: ApplicationSnapshot["models"];
	/** The model a new chat starts with, published with the model list. */
	startupModel?: ApplicationSnapshot["startupModel"];
	messages: ReadonlyMap<string, ApplicationMessage>;
	tools: ReadonlyMap<string, ApplicationTool>;
	activities: ReadonlyMap<string, ApplicationActivity>;
	runId: string | undefined;
	streaming: boolean;
	status: "idle" | "compacting" | "retrying" | "stalled";
	/** One line on why `status` is not idle, e.g. how long the model has been quiet. */
	statusDetail?: string;
	/** When `status` ends on its own (ms since the epoch): the start of a retry's attempt. */
	statusUntil?: number;
	/** While retrying: which retry it is. */
	statusRetry?: ApplicationSnapshot["statusRetry"];
	/** While compacting: why, and how far the summary has come. */
	statusCompaction?: ApplicationSnapshot["statusCompaction"];
	/** The blocking dialog the run waits on, until it closes. */
	awaiting?: ApplicationAwaiting;
	/** What the session is doing, as the host last published it; undefined before the first publication. */
	phase?: ApplicationPhase;
	/** While `phase` is not terminal: when its job started (ms since the epoch). */
	jobStartedAt?: number;
	steering: string[];
	followUp: string[];
	errors: ApplicationError[];
	receipts: ReadonlyMap<string, { fingerprint: string; receipt: ApplicationReceipt }>;
}

export type ApplicationStateStore = StoreApi<ApplicationRuntimeState>;

/** Read-only view of the state store; structurally a `StateSource` of the terminal UI library. */
export interface ApplicationStateSource {
	getState(): ApplicationRuntimeState;
	/** Calls `listener` once per committed change (each published event); returns the unsubscribe function. */
	subscribe(listener: () => void): () => void;
}

export function initialApplicationState(sessionId: string): ApplicationRuntimeState {
	return {
		revision: 0,
		sessionId,
		messages: new Map(),
		tools: new Map(),
		activities: new Map(),
		runId: undefined,
		streaming: false,
		status: "idle",
		steering: [],
		followUp: [],
		errors: [],
		receipts: new Map(),
	};
}

export function createApplicationState(sessionId = ""): ApplicationStateStore {
	return createStore<ApplicationRuntimeState>()(() => initialApplicationState(sessionId));
}

/** Apply lifecycle facts before notifying either local or serialized consumers. */
export function acceptApplicationEvent(store: ApplicationStateStore, event: ApplicationEvent): void {
	switch (event.type) {
		case "session.model":
			store.setState({ model: event.model ? structuredClone(event.model) : undefined });
			break;
		case "session.usage":
			store.setState({ usage: { ...event.usage } });
			break;
		case "session.quota":
			store.setState({ quota: structuredClone(event.quota) });
			break;
		case "session.models":
			store.setState({
				models: structuredClone(event.models),
				startupModel: event.startupModel ? { ...event.startupModel } : undefined,
			});
			break;
		case "run.started":
			store.setState({ runId: event.runId, streaming: true });
			break;
		case "run.settled":
			store.setState({ runId: undefined, streaming: false });
			break;
		case "session.status":
			store.setState({
				status: event.status,
				statusDetail: event.detail,
				statusUntil: event.until,
				statusRetry: event.retry ? { ...event.retry } : undefined,
				statusCompaction: event.compaction ? { ...event.compaction } : undefined,
			});
			break;
		case "session.awaiting":
			store.setState({ awaiting: event.awaiting ? { ...event.awaiting } : undefined });
			break;
		case "session.phase":
			store.setState({ phase: structuredClone(event.phase), jobStartedAt: event.jobStartedAt });
			break;
		case "queue.changed":
			store.setState({ steering: [...event.steering], followUp: [...event.followUp] });
			break;
		case "application.error":
			store.setState(({ errors }) => ({
				errors: [...errors.filter((item) => item.id !== event.id), event].slice(-10),
			}));
			break;
		case "command.receipt": {
			const previous = store.getState().receipts.get(event.receipt.id);
			if (previous)
				store.setState(({ receipts }) => ({
					receipts: new Map(receipts).set(event.receipt.id, { ...previous, receipt: { ...event.receipt } }),
				}));
			break;
		}
		default:
			// Transcript, tool, activity and reset events carry no lifecycle state.
			break;
	}
}

const RECEIPT_LIMIT = 1000;
const RECEIPT_KEEP = 500;

/**
 * Make room for one more command receipt. `recording` counts commands still waiting for their durable receipt: they
 * hold a slot as much as the stored ones. At the limit the oldest settled receipts go (they only serve repeated-id
 * idempotency) until `RECEIPT_KEEP` remain; receipts of commands still running are never dropped.
 */
export function reserveReceipt(store: ApplicationStateStore, recording = 0): void {
	const { receipts } = store.getState();
	if (receipts.size + recording < RECEIPT_LIMIT) return;
	const kept = new Map(receipts);
	for (const [id, { receipt }] of receipts) {
		if (kept.size + recording <= RECEIPT_KEEP) break;
		if (receipt.status !== "accepted") kept.delete(id);
	}
	if (kept.size + recording >= RECEIPT_LIMIT)
		throw new Error("Command receipt capacity reached; too many commands are still running");
	store.setState({ receipts: kept });
}
