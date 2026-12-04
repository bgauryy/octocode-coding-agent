import type {
	ChatCompletionTool,
	ChatCompletionAssistantMessageParam,
	ChatCompletionDeveloperMessageParam,
	ChatCompletionMessageParam,
	ChatCompletionSystemMessageParam,
	ChatCompletionToolMessageParam,
	ChatCompletionContentPartText,
} from "../ai-sdk/openai-wire-types.ts";
import type { CacheRetention, Model } from "../../types.ts";
import type { AssistantMessageDiagnostic } from "../../utils/diagnostics.ts";
import type { InstructionBlocks } from "../../utils/instruction-split.ts";
import { completionsWireFacts, planCompletionsMarks, toolName, type CompletionsMarkPlan } from "./cache-plan.ts";
import { findPreviousTailIndex } from "../anthropic-messages/cache-breakpoints.ts";
import type { OpenAICompatCacheControl, ResolvedOpenAICompletionsCompat } from "./types.ts";

type ChatCompletionInstructionMessageParam = ChatCompletionDeveloperMessageParam | ChatCompletionSystemMessageParam;

type ChatCompletionTextPartWithCacheControl = ChatCompletionContentPartText & {
	cache_control?: OpenAICompatCacheControl;
};

type ChatCompletionToolWithCacheControl = ChatCompletionTool & {
	cache_control?: OpenAICompatCacheControl;
};

/** Claude models this process already told that they send no cache markers. */
const reportedUnmarkedClaude = new Set<string>();

/**
 * The one-time notice for a Claude model on Chat Completions that sends no cache markers: Claude caches only what
 * `cache_control` marks, so every turn is billed in full. The format is never turned on here, since only the user
 * knows whether their gateway forwards the field: OpenRouter's `anthropic/` ids are detected, but a LiteLLM or other
 * proxy has no fixed host, and a server that validates its request body rejects an unknown field. Undefined after the
 * model's first notice in this process, with caching off, with markers on, or for a model that names no Claude.
 */
export function takeUnmarkedClaudeNotice(
	model: Pick<Model<"openai-completions">, "provider" | "id" | "name">,
	compat: Pick<ResolvedOpenAICompletionsCompat, "cacheControlFormat">,
	cacheRetention: CacheRetention,
): AssistantMessageDiagnostic | undefined {
	if (cacheRetention === "none" || compat.cacheControlFormat === "anthropic") return undefined;
	if (!/claude/i.test(`${model.id} ${model.name}`)) return undefined;
	const key = `${model.provider}/${model.id}`;
	if (reportedUnmarkedClaude.has(key)) return undefined;
	reportedUnmarkedClaude.add(key);
	return {
		type: "cache_unavailable",
		timestamp: Date.now(),
		details: {
			reason: "no_cache_markers",
			model: key,
			fix: 'This Claude model gets no cache_control markers, so nothing is cached. If the gateway forwards Anthropic cache_control fields (LiteLLM documents it), set "compat": { "cacheControlFormat": "anthropic" } on the model in models.json.',
		},
	};
}

/**
 * Places markers where the marker plan says (the layout the Anthropic adapter uses): marks the leading instructions and last tool with `instructionCacheControl` and the last
 * conversation message with `cacheControl`, and returns whether every marker placed was a 1h marker: the endpoint reports
 * one write count with no split by lifetime, so that is when the write is billed at the 1h rate (`parseChunkUsage`).
 * Either control may be undefined to skip that layer. A second history breakpoint
 * on the previous request's tail uses the free slot, so a long assistant turn cannot push the last cache write out of
 * the 20-block lookback window.
 *
 * With `splitSystem`, the leading prompt becomes its cached blocks, each marked, and then the volatile block without
 * a marker. A second cached block replaces the tools-only marker: the base block's marker already covers the tools
 * that precede it, so the marker count never exceeds four. Without a leading string prompt equal to the blocks
 * joined, the prompt stays one block.
 *
 * With `toolCacheBoundary` (the first tool roles declare differently), the tool marker goes on the tool before it, so
 * an agent of one role reads the tool prefix another role wrote; with two cached blocks it takes the base block's
 * marker, as in the Anthropic adapter. A boundary that names the first tool or no tool changes nothing.
 */
export function applyAnthropicCacheControl(
	messages: ChatCompletionMessageParam[],
	tools: ChatCompletionTool[] | undefined,
	cacheControl: OpenAICompatCacheControl | undefined,
	instructionCacheControl: OpenAICompatCacheControl | undefined,
	splitSystem?: InstructionBlocks,
	toolCacheBoundary?: string,
): boolean {
	const plan = planCompletionsMarks(
		completionsWireFacts(messages, tools),
		{ history: cacheControl, instructions: instructionCacheControl },
		splitSystem,
		toolCacheBoundary,
	);
	return applyCompletionsMarks(plan, messages, tools);
}

/**
 * Puts the markers of `plan` on the wire `messages` and `tools`, in place, and says whether every marker placed was a
 * 1h marker. Mutation only: which layers carry a marker, the blocks and the tool were decided by the plan. The tail
 * and previous-tail marks are resolved here because only the wire list says which message can carry text.
 */
export function applyCompletionsMarks(
	plan: CompletionsMarkPlan,
	messages: ChatCompletionMessageParam[],
	tools: ChatCompletionTool[] | undefined,
): boolean {
	const ttls = new Set<string>();
	const placed = (control: OpenAICompatCacheControl, marked: boolean) => {
		if (marked) ttls.add(control.ttl ?? "5m");
	};
	if (plan.system) {
		const { control, split, marked } = plan.system;
		const system = messages.find((candidate) => candidate.role === "system" || candidate.role === "developer");
		if (split) setSplitSystemPrompt(system!, split, control, marked);
		placed(control, split ? marked.some(Boolean) : marked[0] && addCacheControlToSystemPrompt(messages, control));
		if (plan.tool && tools) {
			const tool = tools.find((candidate) => toolName(candidate) === plan.tool!.name);
			if (tool) placed(control, markTool(tool, control));
		}
	}
	if (plan.history) {
		const { control, marks } = plan.history;
		placed(control, addCacheControlToLastConversationMessage(messages, control));
		if (marks > 1) placed(control, addHistoryLookbackBreakpoint(messages, control));
	}
	return ttls.size === 1 && ttls.has("1h");
}

/**
 * Marks the user or tool-result message that precedes the final assistant turn, the previous request's tail, and says
 * whether it did. Does nothing without a free slot, without a conversation breakpoint to anchor on, or when the
 * previous tail cannot carry a marker.
 */
function addHistoryLookbackBreakpoint(
	messages: ChatCompletionMessageParam[],
	cacheControl: OpenAICompatCacheControl,
): boolean {
	const tailIndex = findPreviousTailIndex(messages);
	if (tailIndex < 0) return false;
	const message = messages[tailIndex];
	return (message.role === "user" || message.role === "tool") && addCacheControlToMessage(message, cacheControl);
}

/** Replaces the leading prompt with its cached blocks, each marked where the plan says, then the unmarked volatile block. */
function setSplitSystemPrompt(
	message: ChatCompletionInstructionMessageParam,
	blocks: { cached: readonly string[]; volatile?: string },
	cacheControl: OpenAICompatCacheControl,
	marked: readonly boolean[],
): void {
	message.content = [
		...blocks.cached.map((text, index) =>
			marked[index] ? { type: "text", text, cache_control: cacheControl } : { type: "text", text },
		),
		...(blocks.volatile === undefined ? [] : [{ type: "text", text: blocks.volatile }]),
	] as ChatCompletionTextPartWithCacheControl[];
}

function addCacheControlToSystemPrompt(
	messages: ChatCompletionMessageParam[],
	cacheControl: OpenAICompatCacheControl,
): boolean {
	const message = messages.find((candidate) => candidate.role === "system" || candidate.role === "developer");
	return !!message && addCacheControlToInstructionMessage(message, cacheControl);
}

function addCacheControlToLastConversationMessage(
	messages: ChatCompletionMessageParam[],
	cacheControl: OpenAICompatCacheControl,
): boolean {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "user" || message.role === "assistant" || message.role === "tool") {
			if (addCacheControlToMessage(message, cacheControl)) {
				return true;
			}
		}
	}
	return false;
}

function markTool(tool: ChatCompletionTool, cacheControl: OpenAICompatCacheControl): true {
	(tool as ChatCompletionToolWithCacheControl).cache_control = cacheControl;
	return true;
}

function addCacheControlToInstructionMessage(
	message: ChatCompletionInstructionMessageParam,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	return addCacheControlToTextContent(message, cacheControl);
}

function addCacheControlToMessage(
	message: ChatCompletionMessageParam,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	if (message.role === "user" || message.role === "assistant" || message.role === "tool") {
		return addCacheControlToTextContent(message, cacheControl);
	}
	return false;
}

function addCacheControlToTextContent(
	message:
		| ChatCompletionInstructionMessageParam
		| ChatCompletionAssistantMessageParam
		| ChatCompletionToolMessageParam
		| Extract<ChatCompletionMessageParam, { role: "user" }>,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	const content = message.content;
	if (typeof content === "string") {
		if (content.length === 0) {
			return false;
		}
		message.content = [
			{
				type: "text",
				text: content,
				cache_control: cacheControl,
			},
		] as ChatCompletionTextPartWithCacheControl[];
		return true;
	}

	if (!Array.isArray(content)) {
		return false;
	}

	for (let i = content.length - 1; i >= 0; i--) {
		const part = content[i];
		if (part?.type === "text") {
			const textPart = part as ChatCompletionTextPartWithCacheControl;
			textPart.cache_control = cacheControl;
			return true;
		}
	}

	return false;
}
