import {
	getCurrentTools,
	getToolStateChanges,
	type SystemMessage,
	type ToolStateChanges,
	toToolDeclaration,
} from "@octocodeai/octocode-ai";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool, InputBatch } from "../types.ts";
import type { AgentEventSink } from "./events.ts";

export interface InputCommitter {
	(messages: AgentMessage[], signal?: AbortSignal): Promise<void>;
	uncommitted(messages: readonly AgentMessage[]): AgentMessage[];
}

const replacedSystem = new WeakMap<AgentMessage, AgentMessage>();

export function inputCommitter(
	context: AgentContext,
	recorded: AgentMessage[],
	emit: AgentEventSink,
	syncTools?: () => AgentTool<any>[] | undefined,
): InputCommitter {
	const committed = new Set<AgentMessage>();
	const commit = async (messages: AgentMessage[], signal?: AbortSignal): Promise<void> => {
		const pending = messages.filter((message) => !committed.has(message));
		if (signal?.aborted) return;
		const refreshedTools = syncTools?.();
		if (refreshedTools) context.tools = refreshedTools;
		for (const message of declareToolChanges(context, pending)) {
			if (signal?.aborted) break;
			committed.add(message);
			const source = replacedSystem.get(message);
			if (source) committed.add(source);
			await emit({ type: "message_start", message });
			await emit({ type: "message_end", message });
			context.messages.push(message);
			recorded.push(message);
		}
	};
	commit.uncommitted = (messages: readonly AgentMessage[]) => messages.filter((message) => !committed.has(message));
	return commit;
}

export async function commitInputBatch(
	batch: InputBatch,
	preparedMessages: AgentMessage[],
	config: Pick<AgentLoopConfig, "prepareInput" | "restoreQueuedMessages">,
	signal: AbortSignal | undefined,
	commit: InputCommitter,
): Promise<boolean> {
	const restoreUncommitted = () => {
		if (batch.kind === "initial" || batch.messages.length === 0) return;
		const uncommitted = commit.uncommitted(batch.messages);
		if (uncommitted.length > 0) config.restoreQueuedMessages?.(batch.kind, uncommitted);
	};
	try {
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
 * the executable set, so replay always yields exactly `context.tools`, plus the declared tools
 * in `context.pendingToolNames` that are not executable yet. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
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
	const delta = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		(context.tools ?? []).map(declarationOf),
	);
	// Pending tools keep their previous declaration until they register or the host drops them.
	const awaiting = context.pendingToolNames?.();
	const changes = awaiting?.size
		? { ...delta, toolsRemoved: delta.toolsRemoved.filter((tool) => !awaiting.has(tool.name)) }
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

type Declared = NonNullable<AgentContext["tools"]>[number];
const declarations = new WeakMap<
	Declared,
	{
		source: Pick<Declared, "name" | "description" | "parameters" | "constrainedSampling">;
		declaration: ReturnType<typeof toToolDeclaration>;
	}
>();

/**
 * The declaration of an executable tool, built once per tool object and reused while its name, description,
 * parameters object and sampling flag are the same: this runs for every tool before every request, and each
 * `toToolDeclaration` copies the whole schema. A declaration is never edited after it is built.
 */
function declarationOf(tool: Declared): ReturnType<typeof toToolDeclaration> {
	const known = declarations.get(tool);
	if (
		known &&
		known.source.name === tool.name &&
		known.source.description === tool.description &&
		known.source.parameters === tool.parameters &&
		known.source.constrainedSampling === tool.constrainedSampling
	)
		return known.declaration;
	const declaration = toToolDeclaration(tool);
	declarations.set(tool, {
		source: {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			constrainedSampling: tool.constrainedSampling,
		},
		declaration,
	});
	return declaration;
}

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}
