/** Shared inputs of the OpenAI plan cases: the retention and conversation shapes both protocols run on. */
import type { Model, StreamOptions, TranscriptContext } from "../../src/types.ts";
import { nativeTo } from "../cache-matrix/wire.ts";
import { transcript, user } from "../cache-matrix/transcripts.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

export interface PlanCase<F, S = unknown> {
	name: string;
	facts: F;
	/** The inputs the facts came from, for the check that extraction and the decision agree. */
	source: () => S;
}

export const RETENTIONS: [string, StreamOptions][] = [
	...CACHE_CASES.map((c): [string, StreamOptions] => [c.label, c.options]),
	["instructions long under short history", { cacheRetention: "short", instructionCacheRetention: "long" }],
	[
		"history none keeps instruction cache",
		{ cacheRetention: "none", instructionCacheRetention: "long", keepInstructionCache: true },
	],
	["instructions none under long history", { cacheRetention: "long", instructionCacheRetention: "none" }],
	["history none, instruction retention without keep", { cacheRetention: "none", instructionCacheRetention: "long" }],
	["environment long", { env: { OCTOCODE_CACHE_RETENTION: "long" } }],
	["environment instructions long", { env: { OCTOCODE_INSTRUCTION_CACHE_RETENTION: "long" } }],
];

export const WORKSPACE_SPLIT = {
	instructionCacheBoundary: "docs",
	instructionWorkspaceBoundary: "project_context",
	instructionVolatileBoundary: "cwd",
	toolCacheBoundary: "search",
} satisfies StreamOptions;

export interface Shape {
	label: string;
	build: (model: Model<any>) => TranscriptContext | undefined;
	options: StreamOptions;
}

const one = (model: Model<any>) => transcript(nativeTo(model, [user("hi", 1)]), []);

export const SHAPES: Shape[] = [
	{ label: "conversation", build: conversation, options: BOUNDARIES },
	{ label: "conversation, three cached blocks", build: conversation, options: WORKSPACE_SPLIT },
	{ label: "conversation, no boundaries", build: conversation, options: {} },
	{ label: "one message, no tools", build: one, options: BOUNDARIES },
	{
		label: "no system message",
		build: (model) => ({ messages: nativeTo(model, [user("hi", 1)]) }) as unknown as TranscriptContext,
		options: BOUNDARIES,
	},
	{ label: "no context", build: () => undefined, options: BOUNDARIES },
];

export const LEVELS = [undefined, "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Long keys exercise the 64 code point limit: the emoji are one code point each and two UTF-16 units. */
export const LONG_KEY = `k${"😀".repeat(70)}`;
