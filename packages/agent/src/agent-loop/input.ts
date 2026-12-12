import {
	getCurrentTools,
	getToolStateChanges,
	type SystemMessage,
	type ToolStateChanges,
} from "@octocodeai/octocode-ai";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool, InputBatch } from "../types.ts";
import type { AgentEventSink } from "./events.ts";

export interface InputCommitter {
	(messages: AgentMessage[], signal?: AbortSignal): Promise<void>;
	/** A rejected input is settled even if a later input fails. It must never be restored or sent. */
	discard(message: AgentMessage): void;
	isSettled(message: AgentMessage): boolean;
	uncommitted(messages: readonly AgentMessage[]): AgentMessage[];
}

const replacedSystem = new WeakMap<AgentMessage, AgentMessage>();

export function inputCommitter(
	context: AgentContext,
	recorded: AgentMessage[],
	emit: AgentEventSink,
	syncTools?: () => AgentTool<any>[] | undefined,
): InputCommitter {
	const settled = new Set<AgentMessage>();
	// The session commits gated inputs individually. Only system entries affect declarations.
	// Keep that small subset for this batch, including tool changes committed between hooks.
	let transcript = context.messages;
	let seen = 0;
	let systems: SystemMessage[] = [];
	const commit = async (messages: AgentMessage[], signal?: AbortSignal): Promise<void> => {
		const pending = messages.filter((message) => !settled.has(message));
		if (signal?.aborted) return;
		const refreshedTools = syncTools?.();
		if (refreshedTools) context.tools = refreshedTools;
		if (transcript !== context.messages || seen > transcript.length) {
			transcript = context.messages;
			systems = [];
			seen = 0;
		}
		while (seen < transcript.length) {
			const entry = transcript[seen++];
			if (entry.role === "system") systems.push(entry);
		}
		for (const message of declareToolChanges(context, systems, pending)) {
			if (signal?.aborted) break;
			await emit({ type: "message_start", message });
			await emit({ type: "message_end", message });
			settled.add(message);
			const source = replacedSystem.get(message);
			if (source) settled.add(source);
			context.messages.push(message);
			recorded.push(message);
		}
	};
	commit.discard = (message: AgentMessage) => {
		settled.add(message);
	};
	commit.isSettled = (message: AgentMessage) => settled.has(message);
	commit.uncommitted = (messages: readonly AgentMessage[]) => messages.filter((message) => !settled.has(message));
	return commit;
}

export async function commitInputBatch(
	batch: InputBatch,
	preparedMessages: AgentMessage[],
	config: Pick<AgentLoopConfig, "prepareInput" | "restoreQueuedMessages">,
	signal: AbortSignal | undefined,
	commit: InputCommitter,
	select?: AgentLoopConfig["onInputSelected"],
): Promise<boolean> {
	const restoreUncommitted = () => {
		if (batch.kind === "initial" || batch.messages.length === 0) return;
		const uncommitted = commit.uncommitted(batch.messages);
		if (uncommitted.length > 0) config.restoreQueuedMessages?.(batch.kind, uncommitted);
	};
	try {
		// Staged turns have already selected before prepareNextTurn. Direct polls select inside the recovery boundary.
		if (batch.messages.length) select?.(batch);
		let prefix = preparedMessages;
		if (config.prepareInput && batch.messages.length > 0 && prefix.length > 0) {
			await commit(prefix);
			prefix = [];
		}
		const input =
			batch.kind === "initial" || batch.messages.length > 0
				? await config.prepareInput?.(batch, signal, commit)
				: undefined;
		await commit([...prefix, ...(input?.messages ?? batch.messages)], input?.stop ? signal : undefined);
		if (input?.stop) {
			if (signal?.aborted) restoreUncommitted();
			return true;
		}
		return false;
	} catch (error) {
		restoreUncommitted();
		throw error;
	}
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`, except the declared tools
 * in `context.pendingToolNames`, which keep their declaration (executable or not). Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(
	context: AgentContext,
	systems: SystemMessage[],
	pendingMessages: AgentMessage[],
): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) => (index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message))
		: pendingMessages;
	// Raw tools go in: the per-tool serialized-declaration cache in `@octocodeai/octocode-ai` hits for each of them.
	const delta = getToolStateChanges(
		getCurrentTools(pending ? [...systems, ...baseline] : systems),
		context.tools ?? [],
	);
	// Pending tools keep their previous declaration until they register or the host drops them: neither removed nor
	// redefined.
	const awaiting = context.pendingToolNames?.();
	const changes = awaiting?.size
		? {
				toolsAdded: delta.toolsAdded.filter(
					(tool) => !awaiting.has(tool.name) || !delta.toolsRemoved.some((removed) => removed.name === tool.name),
				),
				toolsRemoved: delta.toolsRemoved.filter((tool) => !awaiting.has(tool.name)),
			}
		: delta;
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		const rewritten = withToolChanges(pending, changes);
		replacedSystem.set(rewritten, pending);
		return baseline.map((message, index) => (index === systemIndex ? rewritten : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}
