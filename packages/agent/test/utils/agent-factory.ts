/**
 * One factory for the agent under test: `RuntimeAgent` on the real Rust runtime (the addon built by
 * `node scripts/build/build-rust-napi.mjs`; every test is skipped when it is absent). `AGENT_IMPL=runtime` serves the
 * same agent from the in-memory sequencer instead, a test double of the runtime's loop that needs no addon.
 *
 * The loop entry points (`agentLoop`, `runAgentLoop`, ...) are exported from here too: a test that drives a loop
 * directly runs a `RunState` served over ports by the same runtime.
 */
import { EventStream } from "@octocodeai/octocode-ai";
import { beforeEach } from "vitest";
import type { Agent, AgentOptions } from "../../src/index.ts";
import { runFailureMessage } from "../../src/loop-steps.ts";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage, StreamFn } from "../../src/types.ts";
import {
	buildRunSpec,
	createRustRuntime,
	portHandlers,
	RunState,
	RuntimeAgent,
	type RuntimeRunSpec,
} from "../../../coding-agent/src/core/runtime-agent/index.ts";
import { isRustCoreNapiAvailable } from "../../../coding-agent/src/core/rust-core/napi-bridge.ts";
import { type PortCallLog, createInMemorySequencer } from "./runtime-sequencer.ts";

const useRust = process.env.AGENT_IMPL !== "runtime";

if (useRust && !isRustCoreNapiAvailable()) {
	// Without the addon there is nothing to run against: every test of the file is skipped, not failed.
	process.stderr.write("target/release/octocode-core.node is not built; skipping.\n");
	beforeEach((context) => context.skip());
}

/** The one runtime of this worker on the real runtime; the tests that use it share its pool. */
let rust: ReturnType<typeof createRustRuntime> | undefined;
const runtimeOf = () => (useRust ? (rust ??= createRustRuntime()) : createInMemorySequencer(portCalls));

/** Port calls of the runs made through this module, for tests that pin the call order. */
export const portCalls: PortCallLog[] = [];

export function makeAgent(options: AgentOptions): Agent {
	return new RuntimeAgent({ ...options, runtime: runtimeOf() });
}

type Emit = (event: AgentEvent) => Promise<void> | void;
type LoopStart = { mode: RuntimeRunSpec["mode"]; inputKind: RuntimeRunSpec["inputKind"] };

async function runOnRuntime(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: Emit,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	start: LoopStart,
): Promise<AgentMessage[]> {
	const spec = buildRunSpec(start.mode, start.inputKind, prompts, context, config);
	const run = new RunState(spec, prompts, context, config, streamFn, signal ?? new AbortController().signal, emit);
	await runtimeOf().run(spec, portHandlers(run), run.signal);
	return run.newMessages;
}

export function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: Emit,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	options?: { initialKind?: "initial" | "steer" | "followUp" },
): Promise<AgentMessage[]> {
	return runOnRuntime(prompts, context, config, emit, signal, streamFn, {
		mode: "prompt",
		inputKind: options?.initialKind ?? "initial",
	});
}

export function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: Emit,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0 || context.messages.every((message) => message.role === "system")) {
		return Promise.reject(new Error("Cannot continue: no messages in context"));
	}
	if (context.messages[context.messages.length - 1].role === "assistant") {
		return Promise.reject(new Error("Cannot continue from message role: assistant"));
	}
	return runOnRuntime([], context, config, emit, signal, streamFn, { mode: "continue", inputKind: "initial" });
}

const createStream = () =>
	new EventStream<AgentEvent, AgentMessage[]>(
		(event) => event.type === "agent_end",
		(event) => (event.type === "agent_end" ? event.messages : []),
	);

function endWithFailure(
	stream: ReturnType<typeof createStream>,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	error: unknown,
): void {
	const message = runFailureMessage(config.model, error, signal?.aborted === true);
	stream.push({ type: "message_start", message });
	stream.push({ type: "message_end", message });
	stream.push({ type: "turn_end", message, toolResults: [] });
	stream.push({ type: "agent_end", messages: [message] });
}

export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): ReturnType<typeof createStream> {
	const stream = createStream();
	void runAgentLoop(prompts, context, config, async (event) => stream.push(event), signal, streamFn).then(
		(messages) => stream.end(messages),
		(error) => endWithFailure(stream, config, signal, error),
	);
	return stream;
}

export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): ReturnType<typeof createStream> {
	if (context.messages.length === 0 || context.messages.every((message) => message.role === "system")) {
		throw new Error("Cannot continue: no messages in context");
	}
	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}
	const stream = createStream();
	void runAgentLoopContinue(context, config, async (event) => stream.push(event), signal, streamFn).then(
		(messages) => stream.end(messages),
		(error) => endWithFailure(stream, config, signal, error),
	);
	return stream;
}
