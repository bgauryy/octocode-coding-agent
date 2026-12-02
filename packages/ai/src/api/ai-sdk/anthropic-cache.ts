import type { ModelMessage, ToolSet } from "ai";
import type { ProviderOptions } from "@ai-sdk/provider-utils";
import type { Model, TranscriptContext } from "../../types.ts";
import type { AnthropicOptions } from "../anthropic-messages/types.ts";
import { getAnthropicCompat, getLayeredCacheControl } from "../anthropic-messages/compat.ts";
import { resolveLayeredCacheRetention } from "../../utils/cache-policy.ts";
import { CACHE_PROFILES, countHistoryTurns, planCacheMarkers } from "../../utils/cache-profiles.ts";
import { splitSystemMessageIntoBlocks } from "../../utils/instruction-split.ts";
import { getInitialSystemMessage } from "../../utils/transcript.ts";
import { sanitizeSurrogates } from "../../utils/sanitize-unicode.ts";
import { modelKey, type RequestDiagnostics } from "./request-diagnostics.ts";

type Control = { type: "ephemeral"; ttl?: "1h" | "5m" };
function mark(target: { providerOptions?: ProviderOptions }, control: Control): void {
	target.providerOptions = {
		...target.providerOptions,
		anthropic: { ...target.providerOptions?.anthropic, cacheControl: control },
	};
}
function markTail(message: ModelMessage | undefined, control: Control): boolean {
	if (!message || message.role === "assistant") return false;
	if (typeof message.content === "string") {
		if (!message.content.trim()) return false;
		mark(message, control);
		return true;
	}
	const part = message.content.at(-1);
	if (!part || part.type === "tool-approval-response" || (part.type === "text" && !part.text.trim())) return false;
	mark(part, control);
	return true;
}
/** Where a cache marker goes, in the request as the SDK receives it: system blocks and messages by index, a tool by name. */
export type AnthropicCacheTarget =
	| { kind: "system"; index: number }
	| { kind: "tool"; name: string }
	| { kind: "message"; index: number };

/**
 * Every cache decision of one Anthropic request as plain data. `system` is the leading prompt cut into blocks (absent
 * when it stays one message); message indices count the messages after that cut. `downgraded` says a 1-hour request
 * is sent at the 5-minute tier; `longOnly` says every marker is a 1-hour marker (the write is billed at that rate).
 */
export interface AnthropicCachePlan {
	system?: { cached: string[]; volatile?: string };
	marks: { at: AnthropicCacheTarget; control: Control }[];
	downgraded: boolean;
	longOnly: boolean;
}

/** Whether `message` can carry a marker on its last part (`markTail` would place one). */
function canMarkTail(message: ModelMessage | undefined): boolean {
	if (!message || message.role === "assistant") return false;
	if (typeof message.content === "string") return message.content.trim() !== "";
	const part = message.content.at(-1);
	return !!part && part.type !== "tool-approval-response" && !(part.type === "text" && !part.text.trim());
}

/**
 * Decides where the cache markers of one request go and with which lifetime, without touching the messages or tools.
 * `messages` and `tools` are what the SDK would receive before any marker; the plan applies to them with
 * `applyAnthropicCachePlan`.
 */
export function planAnthropicCache(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: AnthropicOptions,
	messages: readonly ModelMessage[],
	tools: ToolSet,
): AnthropicCachePlan {
	const compat = getAnthropicCompat(model);
	const requested = resolveLayeredCacheRetention(options);
	const { instructions, history } = getLayeredCacheControl(model, requested, options.env);
	const initial = getInitialSystemMessage(context.messages);
	const split =
		instructions && initial
			? splitSystemMessageIntoBlocks(
					initial,
					options.instructionCacheBoundary,
					options.instructionVolatileBoundary,
					options.instructionWorkspaceBoundary,
				)
			: undefined;
	const names = Object.keys(tools).filter((name) => name !== "__octocode_deferred_placeholder__");
	const sharedEnd =
		instructions && compat.supportsCacheControlOnTools && options.toolCacheBoundary
			? Math.max(0, names.indexOf(options.toolCacheBoundary))
			: 0;
	const plan = planCacheMarkers(CACHE_PROFILES.anthropic, {
		instructionBlocks: split ? split.cached.length : instructions && initial ? 1 : 0,
		workspaceBlock: split?.workspace === true,
		instructions: instructions !== undefined,
		history: history !== undefined,
		// The empty system messages that carry only an effort update are not turns a marker can sit on.
		historyTurns: countHistoryTurns(messages.filter((message) => message.role !== "system" || message.content !== "")),
		tools: compat.supportsCacheControlOnTools ? names.length : 0,
		toolBoundary: sharedEnd > 0,
	});
	const downgraded =
		!compat.supportsLongCacheRetention &&
		((requested.instructions === "long" && instructions !== undefined && (plan.tool || plan.blocks.some(Boolean))) ||
			(requested.history === "long" && history !== undefined && plan.history > 0));
	const marks: AnthropicCachePlan["marks"] = [];
	const splitSystem =
		instructions && messages[0]?.role === "system" && initial && split
			? {
					cached: split.cached.map((text) => sanitizeSurrogates(text)),
					...(split.volatile === undefined ? {} : { volatile: sanitizeSurrogates(split.volatile) }),
				}
			: undefined;
	if (instructions && messages[0]?.role === "system" && initial) {
		if (splitSystem) {
			for (const index of splitSystem.cached.keys())
				if (plan.blocks[index]) marks.push({ at: { kind: "system", index }, control: instructions });
		} else if (plan.blocks[0]) marks.push({ at: { kind: "system", index: 0 }, control: instructions });
	}
	if (instructions && plan.tool) {
		const name = names[sharedEnd > 0 ? sharedEnd - 1 : names.length - 1];
		if (tools[name]) marks.push({ at: { kind: "tool", name }, control: instructions });
	}
	// Message indices as the SDK sees them once the leading prompt is cut into blocks.
	const shift = splitSystem ? splitSystem.cached.length + (splitSystem.volatile === undefined ? 0 : 1) - 1 : 0;
	const at = (index: number) => (index > 0 ? index + shift : index);
	const firstNonSystem = messages.findIndex((message) => message.role !== "system");
	let tailIndex = messages.length - 1;
	while (tailIndex >= 0 && messages[tailIndex].role === "system" && messages[tailIndex].content === "") tailIndex--;
	const tail = firstNonSystem >= 0 && tailIndex >= firstNonSystem ? messages[tailIndex] : undefined;
	if (history && plan.history > 0 && tail && canMarkTail(tail)) {
		marks.push({ at: { kind: "message", index: at(tailIndex) }, control: history });
		if (plan.history > 1) {
			let assistant = tailIndex - 1;
			while (assistant >= firstNonSystem && messages[assistant].role !== "assistant") assistant--;
			let previous = assistant - 1;
			while (previous >= firstNonSystem && messages[previous].role === "system" && messages[previous].content === "")
				previous--;
			if (previous >= firstNonSystem && canMarkTail(messages[previous]))
				marks.push({ at: { kind: "message", index: at(previous) }, control: history });
		}
	}
	const ttls = new Set(marks.map((mark) => mark.control.ttl ?? "5m"));
	return { system: splitSystem, marks, downgraded, longOnly: ttls.size === 1 && ttls.has("1h") };
}

/** Puts the markers of `plan` on `messages` (cutting the leading prompt as the plan says) and `tools`, in place. */
export function applyAnthropicCachePlan(plan: AnthropicCachePlan, messages: ModelMessage[], tools: ToolSet): void {
	const control = (target: AnthropicCacheTarget) => plan.marks.find((mark) => sameTarget(mark.at, target))?.control;
	if (plan.system) {
		const { cached, volatile } = plan.system;
		messages.splice(
			0,
			1,
			...cached.map((text, index): ModelMessage => {
				const message: ModelMessage = { role: "system", content: text };
				const marker = control({ kind: "system", index });
				if (marker) mark(message, marker);
				return message;
			}),
			...(volatile === undefined ? [] : [{ role: "system" as const, content: volatile }]),
		);
	}
	for (const { at, control: marker } of plan.marks) {
		if (at.kind === "system" && !plan.system) mark(messages[0], marker);
		else if (at.kind === "tool") mark(tools[at.name], marker);
		else if (at.kind === "message") markTail(messages[at.index], marker);
	}
}

function sameTarget(a: AnthropicCacheTarget, b: AnthropicCacheTarget): boolean {
	return a.kind === b.kind && JSON.stringify(a) === JSON.stringify(b);
}

export function anthropicSdkCache(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: AnthropicOptions,
	messages: ModelMessage[],
	tools: ToolSet,
	diagnostics?: RequestDiagnostics,
): boolean {
	const plan = planAnthropicCache(model, context, options, messages, tools);
	if (plan.downgraded)
		// The marker still goes out, at the 5-minute tier: only the lifetime is lost.
		diagnostics?.report(
			"cache_retention_downgraded",
			{
				requested: "1h",
				sent: "5m",
				model: model.id,
				fix: "This host is not verified for 1-hour cache entries. If it accepts them, set the model's compat.supportsLongCacheRetention to true.",
			},
			modelKey(model),
		);
	applyAnthropicCachePlan(plan, messages, tools);
	return plan.longOnly;
}
