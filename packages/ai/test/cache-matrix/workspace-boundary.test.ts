/**
 * The workspace block of the leading prompt (`instructionWorkspaceBoundary`): the sections that differ between
 * workspaces. Where a provider takes explicit breakpoints, the blocks before it are marked and shared across
 * workspaces; the workspace block and the volatile block carry no breakpoint of their own.
 */
import { describe, expect, it } from "vitest";
import type { Message, StreamOptions, SystemMessage, TranscriptContext } from "../../src/types.ts";
import { getSystemMessageText } from "../../src/utils/text.ts";
import { wireCase, wireRequest } from "./wire.ts";

const head: SystemMessage = {
	role: "system",
	content: "Base.",
	sections: { docs: "Docs.", addendum: "Addendum.", project_context: "Project.", cwd: "Cwd." },
	timestamp: 0,
};
const user: Message = { role: "user", content: "task", timestamp: 1 };
const context = () => ({ messages: [head, user] }) as TranscriptContext;
const boundaries: StreamOptions = {
	cacheRetention: "short",
	instructionCacheRetention: "long",
	instructionCacheBoundary: "addendum",
	instructionVolatileBoundary: "cwd",
};

interface Block {
	text: string;
	prompt_cache_breakpoint?: { mode: string; ttl: string };
}

describe("OpenAI Responses workspace boundary", () => {
	it("leaves the workspace block without a breakpoint and joins to the same text", async () => {
		const entry = wireCase("responses");
		const { payload } = await wireRequest(entry, context(), {
			...boundaries,
			instructionWorkspaceBoundary: "project_context",
		});
		const blocks = payload.input[0].content as Block[];
		expect(blocks.map((block) => block.text)).toEqual(["Base.\n\nDocs.\n\n", "Addendum.\n\n", "Project.\n\n", "Cwd."]);
		expect(blocks.map((block) => block.prompt_cache_breakpoint !== undefined)).toEqual([true, true, false, false]);
		expect(blocks.map((block) => block.text).join("")).toBe(getSystemMessageText(head));
	});

	it("is unchanged without a workspace boundary", async () => {
		const entry = wireCase("responses");
		const { payload } = await wireRequest(entry, context(), boundaries);
		const blocks = payload.input[0].content as Block[];
		expect(blocks.map((block) => block.prompt_cache_breakpoint !== undefined)).toEqual([true, true, false]);
	});
});

describe("Anthropic workspace block marker", () => {
	const assistantTurn = (at: number): Message =>
		({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: at,
		}) as Message;
	const options = { ...boundaries, instructionWorkspaceBoundary: "project_context" };
	const marked = (payload: Record<string, any>) =>
		(payload.system as { text: string; cache_control?: { ttl?: string } }[]).map((block) => block.cache_control?.ttl);

	// The workspace block takes only the slot the tools, the shared blocks and the history leave: on the first request
	// one history slot is free, and from the second request the two history markers use it. Its first-request marker
	// is a deliberate trade: it keeps the block readable for the pauses of a short session at the long tier's price.
	it("is marked on the first request and gives its slot to the history from the second", async () => {
		const entry = wireCase("anthropic");
		const first = await wireRequest(entry, { messages: [head, user] } as TranscriptContext, options);
		const second = await wireRequest(
			entry,
			{ messages: [head, user, assistantTurn(2), { role: "user", content: "two", timestamp: 3 }] } as TranscriptContext,
			options,
		);
		expect(marked(first.payload)).toEqual(["1h", "1h", "1h", undefined]);
		expect(marked(second.payload)).toEqual(["1h", "1h", undefined, undefined]);
	});
});
