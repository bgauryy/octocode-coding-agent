import type { AgentLoopConfig, AgentTool } from "@octocodeai/octocode-agent-core";
import type { Model } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { buildRunSpec, RunState } from "../../src/core/runtime-agent/index.ts";
import { toolPrepare } from "../../src/core/runtime-agent/tool-ports.ts";

const model = { api: "openai-responses", provider: "fixture", id: "mock" } as Model<"openai-responses">;
const request = { toolCallId: "call", name: "read", input: { path: "file" }, early: true };

function fixture(beforeToolCall: NonNullable<AgentLoopConfig["beforeToolCall"]>) {
	const discarded = vi.fn();
	const tool: AgentTool = {
		name: "read",
		label: "read",
		description: "read",
		parameters: Type.Object({ path: Type.String() }),
		execute: async () => ({ content: [], details: undefined }),
	};
	const config: AgentLoopConfig = {
		model,
		convertToLlm: () => [],
		beforeToolCall,
		earlyStart: { mayStart: () => true, onDiscarded: discarded },
	};
	const context = { messages: [], tools: [tool] };
	const run = new RunState(
		buildRunSpec("prompt", "initial", [], context, config),
		[],
		context,
		config,
		() => {
			throw new Error("Preparation must not send a model request");
		},
		new AbortController().signal,
		() => {},
	);
	// Preparation reads the call from the host's current assistant message.
	run.lastAssistant = {
		role: "assistant",
		content: [{ type: "toolCall", id: request.toolCallId, name: request.name, arguments: request.input }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
	};
	run.context.messages.push(run.lastAssistant);
	run.partialInContext = true;
	const cancel = new AbortController();
	const port = { signal: cancel.signal, chunk: () => {} };
	return { run, cancel, port, discarded };
}

it("does not report a discarded call whose preparation hook never ran", async () => {
	const before = vi.fn();
	const { run, cancel, port, discarded } = fixture(before);
	const preparing = toolPrepare(run, request, port);
	cancel.abort();
	run.reportDiscarded(request.toolCallId);
	await preparing;
	expect(before).not.toHaveBeenCalled();
	expect(discarded).not.toHaveBeenCalled();
});

it("passes a call cancellation to a running preparation hook and reports its discard once", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let hookSignal: AbortSignal | undefined;
	const { run, cancel, port, discarded } = fixture(async (_call, signal) => {
		hookSignal = signal;
		entered.resolve();
		await Promise.race([
			release.promise,
			new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true })),
		]);
	});
	const preparing = toolPrepare(run, request, port);
	await Promise.race([
		entered.promise,
		preparing.then(() => {
			throw new Error("Preparation finished without invoking the hook");
		}),
	]);
	try {
		cancel.abort();
		run.reportDiscarded(request.toolCallId);
		expect(hookSignal?.aborted).toBe(true);
		expect(await preparing).toMatchObject({ run: "blocked", result: { isError: true } });
		expect(discarded.mock.calls).toEqual([[request.toolCallId]]);
	} finally {
		release.resolve();
		await preparing;
	}
});
