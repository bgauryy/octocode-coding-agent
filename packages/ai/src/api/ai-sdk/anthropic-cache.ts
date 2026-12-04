import type { ModelMessage, ToolSet } from "ai";
import type { ProviderOptions } from "@ai-sdk/provider-utils";
import type { Model, TranscriptContext } from "../../types.ts";
import type { AnthropicOptions } from "../anthropic-messages/types.ts";
import { anthropicCacheFacts } from "../anthropic-messages/policy-facts.ts";
import { planModel } from "../../model-planner.ts";
import type { AnthropicCacheTarget, Control } from "../anthropic-messages/plan-types.ts";
import { sanitizeSurrogates } from "../../utils/sanitize-unicode.ts";
import { modelKey, type RequestDiagnostics } from "./request-diagnostics.ts";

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

/**
 * Decides where the cache markers of one request go and with which lifetime, without touching the messages or tools.
 * `messages` and `tools` are what the SDK would receive before any marker: their facts go to the model planner, and the
 * plan it returns applies to them with `applyAnthropicCachePlan`.
 */
export function planAnthropicCache(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: AnthropicOptions,
	messages: readonly ModelMessage[],
	tools: ToolSet,
): AnthropicCachePlan {
	const { facts, split } = anthropicCacheFacts(model, context, options, messages, tools);
	const { system, ...decision } = planModel("anthropic-cache", facts);
	if (!system) return decision;
	if (!split || split.cached.length !== system.cached || (split.volatile !== undefined) !== system.volatile)
		throw new Error("The model planner cut the system prompt differently from the facts it was given");
	return {
		...decision,
		system: {
			cached: split.cached.map((text) => sanitizeSurrogates(text)),
			...(split.volatile === undefined ? {} : { volatile: sanitizeSurrogates(split.volatile) }),
		},
	};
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
