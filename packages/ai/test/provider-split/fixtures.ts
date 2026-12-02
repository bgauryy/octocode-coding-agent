/** One conversation shape for every API: instructions in sections, three tools, and a history with two tool calls. */
import type { Message, Model, StreamOptions, TranscriptContext } from "../../src/types.ts";
import { nativeTo } from "../cache-matrix/wire.ts";
import { assistant, toolResult, transcript, user, LOOKUP_THIN, READ, SEARCH } from "../cache-matrix/transcripts.ts";

/** Names of the sections the instruction splitter cuts at (`SECTIONS` in the cache matrix transcripts). */
export const BOUNDARIES = {
	instructionCacheBoundary: "project_context",
	instructionVolatileBoundary: "cwd",
	toolCacheBoundary: "search",
} satisfies StreamOptions;

/**
 * user, assistant tool call, tool result, assistant text, user, assistant tool call, tool result: the request ends on
 * a tool result, with a user turn before the last assistant turn.
 */
export function conversation(model: Model<any>): TranscriptContext {
	const messages: Message[] = [
		user("read a.ts", 1),
		assistant(model, 2, "", { name: "read", id: "call_1", args: { path: "a.ts" } }),
		toolResult("read", "call_1", "file body", 3),
		assistant(model, 4, "It holds a function."),
		user("now search for it", 5),
		assistant(model, 6, "", { name: "search", id: "call_2", args: { query: "fn" } }),
		toolResult("search", "call_2", "a.ts:1", 7),
	];
	return transcript(nativeTo(model, messages), [READ, SEARCH, LOOKUP_THIN]);
}

export interface CacheCase {
	label: string;
	options: StreamOptions;
}

export const CACHE_CASES: CacheCase[] = [
	{ label: "history and instructions long", options: { cacheRetention: "long" } },
	{
		label: "short instructions under long history",
		options: { instructionCacheRetention: "short", cacheRetention: "long" },
	},
	{ label: "default retention", options: {} },
	{ label: "caching off", options: { cacheRetention: "none" } },
];
