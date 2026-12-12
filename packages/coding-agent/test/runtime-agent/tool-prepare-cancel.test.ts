import { getEventListeners } from "node:events";
import type { AgentLoopConfig, AgentTool } from "@octocodeai/octocode-agent-core";
import type { Model } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { buildRunSpec, RunState } from "../../src/core/runtime-agent/index.ts";
import { toolExecute, toolPrepare } from "../../src/core/runtime-agent/tool-ports.ts";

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

it("a throwing early policy cannot strand the next host preparation", async () => {
	const { run, port } = fixture(vi.fn());
	run.config.earlyStart!.mayStart = vi
		.fn()
		.mockImplementationOnce(() => {
			throw new Error("policy failed");
		})
		.mockReturnValue(false);
	await expect(toolPrepare(run, request, port)).rejects.toThrow("policy failed");
	const next = { ...request, toolCallId: "next" };
	run.lastAssistant!.content.push({ type: "toolCall", id: next.toolCallId, name: next.name, arguments: next.input });
	await expect(toolPrepare(run, next, port)).resolves.toMatchObject({ mayStartEarly: false });
}, 1000);

it("detaches abort listeners after successful early preparation and execution", async () => {
	const { run, port } = fixture(vi.fn());
	await toolPrepare(run, request, port);
	expect(getEventListeners(port.signal, "abort")).toHaveLength(0);
	const entry = run.prepared.get(request.toolCallId)!;
	entry.attach();
	const { early: _, ...execute } = request;
	await toolExecute(run, execute, port);
	expect(getEventListeners(port.signal, "abort")).toHaveLength(0);
});
it("releases a withdrawn early tool waiting for attachment on abort", async () => {
	const { run, port, cancel } = fixture(vi.fn());
	const abandoned = vi.fn();
	run.config.onAbandonedTools = abandoned;
	await toolPrepare(run, request, port);
	const { early: _, ...execute } = request;
	const done = toolExecute(run, execute, port);
	await new Promise<void>((resolve) => setImmediate(resolve));
	cancel.abort();
	await done;
	expect(abandoned).toHaveBeenCalledOnce();
	expect(getEventListeners(port.signal, "abort")).toHaveLength(0);
}, 2000);
