import { afterEach, describe, expect, it } from "vitest";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getCurrentTools,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@octocodeai/octocode-ai";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { channel } from "./calls.ts";
import { type HostedChild, hostChild } from "./harness.ts";

const open: Array<{ prepared: PreparedChild; pipe: ReturnType<typeof channel> }> = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pipe.hosts.dispose();
		each.prepared.cleanup();
	}
});

async function started() {
	const prepared = await prepareChild("general", undefined);
	const child = await hostChild(prepared);
	const pipe = channel();
	pipe.add(child.host);
	open.push({ prepared, pipe });
	return { child, pipe, runId: child.host.runId };
}

/** The request a Rust loop makes for the host's start: its prompt, tools and history. */
const requestOf = (child: HostedChild, options: Record<string, unknown> = {}) => ({
	model: { provider: "faux", id: "faux-1", api: "anthropic-messages" },
	systemPrompt: child.host.systemPrompt,
	messages: [...child.host.startMessages] as unknown[],
	tools: child.host.toolDeclarations.map(({ runner: _runner, ...declaration }) => declaration),
	options,
});

describe("model.stream through the run host", () => {
	it("streams the session's request and returns the final message with usage and cost", async () => {
		const { child, pipe, runId } = await started();
		let seen: { context: TranscriptContext; options?: SimpleStreamOptions } | undefined;
		child.faux.setResponses([
			(context: TranscriptContext, options?: SimpleStreamOptions) => {
				seen = { context, options };
				return fauxAssistantMessage([{ type: "text", text: "all done" }]);
			},
		]);
		const settled = await pipe.call(
			runId,
			"model.stream",
			requestOf(child, { thinking: "high", promptCacheKey: "group-1" }),
		);
		if (!settled.reply.ok) throw new Error(settled.reply.error.message);
		const { message, normalized } = settled.reply.payload as {
			message: { content: Array<{ type: string; text?: string }> };
			normalized: {
				text: string;
				stopReason: string;
				usage: {
					input: number;
					output: number;
					cacheRead: number;
					cacheWrite: number;
					totalTokens: number;
					cost?: number;
				};
			};
		};
		expect(settled.chunks.length).toBeGreaterThan(1);
		const kinds = settled.chunks.map((chunk) => (chunk as { event: { type: string } }).event.type);
		expect(kinds[0]).toBe("start");
		expect(kinds).toContain("done");
		expect(message.content.some((block) => block.text === "all done")).toBe(true);
		expect(normalized.text).toBe("all done");
		expect(normalized.stopReason).toBe("stop");
		// The scripted provider reports its prompt as cache writes (as Anthropic does): every token is counted once.
		expect(normalized.usage.input + normalized.usage.cacheWrite + normalized.usage.cacheRead).toBeGreaterThan(0);
		expect(normalized.usage.output).toBeGreaterThan(0);
		expect(normalized.usage.totalTokens).toBe(
			normalized.usage.input + normalized.usage.output + normalized.usage.cacheRead + normalized.usage.cacheWrite,
		);
		expect(normalized.usage.cost).toBe((message as unknown as { usage: { cost: { total: number } } }).usage.cost.total);
		// The provider saw the session's own prompt layout and tools, the task, the thinking level and the cache key.
		const system = getCurrentSystemMessage(seen!.context.messages);
		expect(system?.sections).toEqual(child.host.systemMessage?.sections);
		expect(getCurrentTools(seen!.context.messages).map((tool) => tool.name)).toEqual(
			child.host.toolDeclarations.map((tool) => tool.name),
		);
		expect(seen!.context.messages.some((message) => message.role === "user")).toBe(true);
		expect(seen!.options?.reasoning).toBe("high");
		expect(seen!.options?.promptCacheKey).toBe("group-1");
	}, 60_000);

	it("returns the tool calls of the reply for the runtime to run", async () => {
		const { child, pipe, runId } = await started();
		child.faux.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("file", { reason: "x", queries: [] }, { id: "call-9" })], {
					stopReason: "toolUse",
				}),
		]);
		const settled = await pipe.call(runId, "model.stream", requestOf(child));
		if (!settled.reply.ok) throw new Error(settled.reply.error.message);
		const { normalized } = settled.reply.payload as {
			normalized: { stopReason: string; toolCalls: Array<{ id: string; name: string; arguments: unknown }> };
		};
		expect(normalized.stopReason).toBe("toolUse");
		expect(normalized.toolCalls).toEqual([{ id: "call-9", name: "file", arguments: { reason: "x", queries: [] } }]);
	}, 60_000);

	it("a prompt the runtime changed is sent as given", async () => {
		const { child, pipe, runId } = await started();
		let sent: TranscriptContext | undefined;
		child.faux.setResponses([
			(context: TranscriptContext) => {
				sent = context;
				return fauxAssistantMessage("ok");
			},
		]);
		await pipe.call(runId, "model.stream", { ...requestOf(child), systemPrompt: "A different prompt." });
		const system = getCurrentSystemMessage(sent!.messages);
		expect(JSON.stringify(system)).toContain("A different prompt.");
		expect(JSON.stringify(system)).not.toContain(child.host.systemPrompt.slice(0, 80));
	}, 60_000);

	it("an unknown model is a failed call", async () => {
		const { child, pipe, runId } = await started();
		const settled = await pipe.call(runId, "model.stream", {
			...requestOf(child),
			model: { provider: "faux", id: "missing", api: "anthropic-messages" },
		});
		expect(settled.reply.ok).toBe(false);
	}, 60_000);
});
