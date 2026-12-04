/**
 * The ports a runtime-backed main session serves. The runtime sequences a run (turn order, tool scheduling,
 * steering and follow-up points, cancel, end, and every agent event); each port asks the host to do one step and
 * reports what happened. The shapes are the host-port contract (`packages/contracts/src/host-ports.ts`).
 */
import type { AssistantMessage } from "@octocodeai/octocode-ai";
import type { RuntimeRunResult } from "../rust-core/child-run.ts";
import type {
	HostChunkPayload,
	HostInputKind,
	HostReplyPayload,
	HostRequest,
} from "@octocodeai/octocode-contracts/host-ports";

export type RuntimePortName =
	| "turn.prepare"
	| "turn.begin"
	| "model.stream"
	| "tool.prepare"
	| "tool.execute"
	| "turn.finish"
	| "turn.poll"
	| "event";

/** What a handler sees of its call. */
export interface PortCallContext<P extends RuntimePortName> {
	/** Aborts when the runtime cancels this call (the run was cancelled or the call timed out). */
	signal: AbortSignal;
	/** Stream one chunk of a port that streams (`model.stream`, `tool.execute`). */
	chunk: (payload: P extends "model.stream" | "tool.execute" ? HostChunkPayload<P> : never) => void;
}

type PortHandler<P extends RuntimePortName> = (
	request: HostRequest<P>,
	context: PortCallContext<P>,
) => Promise<HostReplyPayload<P>>;

export type RuntimePortHandlers = { [P in RuntimePortName]: PortHandler<P> };

/** What starts a run and how it is driven (`HostTurns`, plus the model the runtime names in messages it makes). */
export interface RuntimeRunSpec {
	mode: "prompt" | "continue";
	/** Which queue the prompt messages came from (`initial` for a typed prompt). */
	inputKind: HostInputKind;
	promptCount: number;
	toolExecution: "sequential" | "parallel";
	/** The host allows calls to start while their message still streams. */
	earlyStart: boolean;
	model: { api: string; provider: string; id: string };
	thinkingLevel: string;
	/** The prompt messages the run starts with (empty for a continue). */
	input: readonly unknown[];
	/** The run's tools as it starts; later turns may change them, the host builds each request. */
	tools: readonly RuntimeToolDeclaration[];
	cwd: string;
}

/** A tool as the runtime is told of it when a run starts (`ToolDeclaration`). */
interface RuntimeToolDeclaration {
	name: string;
	description: string;
	parameters: unknown;
}

/** The runtime that sequences runs. It calls the handlers; a handler that throws fails the run with that error. */
export interface AgentRuntime {
	/** Resolves with what the runtime settled the run with, when the runtime reports it. */
	run(spec: RuntimeRunSpec, handlers: RuntimePortHandlers, signal: AbortSignal): Promise<RuntimeRunResult | void>;
}

/** The decision-relevant view of a final assistant message (`HostNormalizedMessage`). */
export function normalizeAssistant(message: AssistantMessage): HostReplyPayload<"model.stream">["normalized"] {
	let text = "";
	const toolCalls: { id: string; name: string; arguments: unknown }[] = [];
	for (const block of message.content) {
		if (block.type === "text") text += block.text;
		else if (block.type === "toolCall") toolCalls.push({ id: block.id, name: block.name, arguments: block.arguments });
	}
	const { usage } = message;
	return {
		text,
		toolCalls,
		stopReason: message.stopReason,
		usage: {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			totalTokens: usage.totalTokens,
			cost: usage.cost?.total,
		},
		...(message.errorMessage === undefined ? {} : { errorMessage: message.errorMessage }),
	};
}
