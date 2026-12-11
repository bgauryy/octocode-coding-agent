import { randomUUID } from "node:crypto";
import type {
	ApplicationAsset,
	ApplicationAssetInput,
	ApplicationAssetPayload,
	ApplicationHistory,
	ApplicationEvent,
	ApplicationMessage,
	ApplicationOperation,
	ApplicationOperationArgs,
	ApplicationOperationResult,
} from "@octocodeai/octocode-contracts";
import type {
	ApplicationProjection,
	ProjectionDisplay,
	ProjectionProjector,
	ProjectionStep,
} from "../../rust-core/napi-bridge.ts";
import { type ApplicationOperations, type ApplicationSession, invokeOperation } from "../session-port.ts";
import { acceptApplicationEvent, type ApplicationStateStore, initialApplicationState } from "../state.ts";
import { unavailableMessagePayload } from "../transcript-tools.ts";
import type { ApplicationDelivery } from "./delivery.ts";
import type { SessionFacts } from "./facts.ts";
import { projectionJson, readHostFile } from "./host-output.ts";
import { applicationModel } from "./model.ts";
import type { RustFrameStream } from "./rust-stream.ts";
import type { ToolOutputProjector } from "./types.ts";

/** Build the fallback error event emitted when normalizing or projecting session content throws. */
export function contentUnavailableError(error: unknown): ApplicationEvent {
	const detail = error instanceof Error ? error.message.slice(0, 500) : "Projection failed";
	return {
		type: "application.error",
		id: randomUUID(),
		code: "content-unavailable",
		message: `Some content could not be displayed; the original remains in the session. ${detail}`,
	};
}

/** A tool's own `display()` function, as the session's renderers hold it. */
type DisplayFunction = (input: never) => unknown;

/** The display callback of the Rust projection: a tool's own `display()` drawn from its JSON input. */
export function projectionDisplay(displays: (toolName: string) => DisplayFunction | undefined): ProjectionDisplay {
	return (toolName, input) => {
		const display = displays(toolName);
		if (!display) return null;
		try {
			return JSON.stringify(display(JSON.parse(input) as never));
		} catch (error) {
			return JSON.stringify({ error: String(error) });
		}
	};
}

interface ProjectorRegistration {
	project: ToolOutputProjector;
	active: boolean;
	previous?: ProjectorRegistration;
}

/** Stack of registered tool-output projectors; the latest active registration runs until removed. */
export class ProjectorRegistry {
	private current?: ProjectorRegistration;

	readonly callback: ProjectionProjector = (owner, value) => {
		const projector = this.current;
		if (!projector) return undefined;
		try {
			const text = projector.project(owner, JSON.parse(value));
			return text === undefined ? undefined : JSON.stringify({ text });
		} catch (error) {
			return JSON.stringify({ error: String(error) });
		}
	};

	get active(): boolean {
		return this.current !== undefined;
	}

	register(project: ToolOutputProjector, onChange: () => void): () => void {
		const registration: ProjectorRegistration = { project, active: true, previous: this.current };
		this.current = registration;
		onChange();
		return () => {
			registration.active = false;
			if (this.current !== registration) return;
			let previous = registration.previous;
			while (previous && !previous.active) previous = previous.previous;
			this.current = previous;
			onChange();
		};
	}
}

/** Normalizes one session message through the Rust projection, falling back to an unavailable placeholder on error. */
export function normalizeProjectedMessage(
	projection: ApplicationProjection,
	message: unknown,
	id: string | undefined,
	display: ProjectionDisplay,
	project: ProjectionProjector,
): ApplicationMessage {
	const show = (value: unknown): ApplicationMessage =>
		JSON.parse(projection.normalize(projectionJson(value), id ?? null, display, project)) as ApplicationMessage;
	try {
		return show(message);
	} catch {
		// A display failure does not rewrite the model's outcome or discard the original session message.
		return show(unavailableMessagePayload(message as Record<string, unknown>));
	}
}

/** Reads a projected asset payload, resolving host-file references from disk when present. */
export function readProjectedAsset(projection: ApplicationProjection, id: string): ApplicationAssetPayload | undefined {
	const reported = projection.assetPayload(id);
	if (!reported) return undefined;
	const payload = JSON.parse(reported) as ApplicationAssetPayload & { hostFile?: string };
	return payload.hostFile === undefined ? payload : readHostFile({ asset: payload.asset, hostFile: payload.hostFile });
}

/** Stores an uploaded asset in the projection. */
export function uploadProjectedAsset(
	projection: ApplicationProjection,
	input: ApplicationAssetInput,
): ApplicationAsset {
	return JSON.parse(projection.uploadAsset(input.mimeType, input.data, input.name ?? null)) as ApplicationAsset;
}

export interface HistoryOptions {
	before?: string;
	activityBefore?: string;
	limit?: number;
	sessionId?: string;
}

/** A page of the projection's history. */
export function projectedHistory(projection: ApplicationProjection, options: HistoryOptions): ApplicationHistory {
	return JSON.parse(
		projection.history(options.before ?? null, options.activityBefore ?? null, options.limit ?? null),
	) as ApplicationHistory;
}

/** Runs a session operation; a user shell command also projects its start and completion. */
export function invokeProjected<K extends ApplicationOperation<ApplicationOperations>>(
	session: ApplicationSession,
	projection: ApplicationProjection,
	deliverStep: (step: () => ProjectionStep) => void,
	operation: K,
	args: ApplicationOperationArgs<ApplicationOperations, K>,
): ApplicationOperationResult<ApplicationOperations, K> {
	if (operation !== "runUserBash") return invokeOperation(session, operation, args);
	return runProjectedUserBash(
		session,
		projection,
		deliverStep,
		...(args as unknown as UserBashArgs),
	) as unknown as ApplicationOperationResult<ApplicationOperations, K>;
}

/** Shows every message and tool again after the output projector changed, and sends views a fresh `resync`. */
export function reprojectAll(
	projection: ApplicationProjection,
	projectors: ProjectorRegistry,
	display: ProjectionDisplay,
	stream: Pick<RustFrameStream, "restart" | "resync">,
	safely: (work: () => void) => void,
): void {
	projection.setProjecting(projectors.active);
	safely(() => projection.reproject(display, projectors.callback));
	stream.restart(false);
	stream.resync("overflow");
}

type UserBashArgs = ApplicationOperationArgs<ApplicationOperations, "runUserBash">;
type UserBashResult = ApplicationOperationResult<ApplicationOperations, "runUserBash">;

/** Runs a user `!` shell command while projecting its start and completion activities. */
function runProjectedUserBash(
	session: ApplicationSession,
	projection: ApplicationProjection,
	deliverStep: (step: () => ProjectionStep) => void,
	...[command, options = {}]: UserBashArgs
): UserBashResult {
	const id = options.id ?? randomUUID();
	const excluded = options.excludeFromContext === true;
	// Recorded now, so the command's output names it; announced when the command begins to run.
	deliverStep(() => projection.shellStarted(id, command, excluded, false));
	const onStart = (): void => {
		options.onStart?.();
		deliverStep(() => projection.shellStarted(id, command, excluded, true));
	};
	const running = invokeOperation(session, "runUserBash", [command, { ...options, id, onStart }]);
	void running.then(
		(result) => {
			deliverStep(() => projection.shellEnded(id, true, result.exitCode ?? null, result.cancelled));
		},
		() => {
			deliverStep(() => projection.shellEnded(id, false, null, false));
		},
	);
	return running;
}

/** Feeds one Rust projection step to connected streams, state store, and in-process listeners. */
export function dispatchProjectedStep(
	step: ProjectionStep,
	stream: RustFrameStream,
	state: ApplicationStateStore,
	delivery: ApplicationDelivery,
	followed: boolean,
): void {
	stream.feed(step.frames);
	if (step.events.length === 0) {
		// Events are serialized only for followers; a state view still reads what this step moved.
		delivery.notify();
		return;
	}
	for (const line of step.events) {
		const event = JSON.parse(line) as ApplicationEvent;
		acceptApplicationEvent(state, event);
		if (followed) delivery.notify(event);
		else delivery.notify();
	}
}

/** Serializes `messages` for Rust hydration; if one message throws, keeps the valid ones and reports each failure. */
function safeMessagesJson(messages: readonly unknown[], onError?: (error: unknown) => void): string {
	try {
		return projectionJson(messages);
	} catch {
		const valid: string[] = [];
		for (const message of messages) {
			try {
				valid.push(projectionJson(message));
			} catch (error) {
				onError?.(error);
			}
		}
		return `[${valid.join(",")}]`;
	}
}

/** Syncs the Rust projection and state store when the session id or messages array changed. */
export function syncProjectedSession(options: {
	session: ApplicationSession;
	currentSession: string;
	attached: boolean;
	state: ApplicationStateStore;
	facts: SessionFacts;
	projection: ApplicationProjection;
	display: ProjectionDisplay;
	project: ProjectionProjector;
	feedStep: (step: () => ProjectionStep) => void;
	onError?: (error: unknown) => void;
}): unknown {
	const { session, currentSession, attached, state, facts, projection, display, project, feedStep, onError } = options;
	const sessionId = session.sessionId ?? "";
	if (currentSession !== sessionId) {
		facts.reset();
		state.setState({
			...initialApplicationState(sessionId),
			revision: state.getState().revision,
			model: applicationModel(session),
		});
	} else {
		state.setState({ model: applicationModel(session), errors: [] });
	}
	const branch = session.sessionManager?.getBranch() ?? [];
	const errors: unknown[] = [];
	const messagesJson = safeMessagesJson(session.messages ?? [], (error) => errors.push(error));
	feedStep(() =>
		projection.syncContext(sessionId, messagesJson, JSON.stringify(branch), attached, display, project),
	);
	projection.accept(JSON.stringify({ type: "session.model", model: applicationModel(session) }));
	for (const error of errors) onError?.(error);
	return session.messages;
}
