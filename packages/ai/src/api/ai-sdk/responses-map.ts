import type { ProviderOptions } from "@ai-sdk/provider-utils";
import type { ToolChoice, ToolSet } from "ai";
import type { AssistantMessage, TranscriptContext } from "../../types.ts";
import type { ResponsesModel } from "./responses-model.ts";
import { responsesMessages } from "./responses-messages.ts";
import { responsesRich } from "./responses-rich.ts";
import { responsesPayload } from "./responses-payload.ts";
import { planResponsesRequest } from "./responses-plan.ts";
import type { OpenAIResponsesOptions } from "../openai-responses/types.ts";
import type { SdkMapping } from "./stream.ts";
import { applySdkUsage } from "./events.ts";
import { calculateCost } from "../../models/model-helpers.ts";
import { parseTextSignature } from "../openai-responses-shared/text-signature.ts";
import { applyServiceTierPricing } from "../openai-responses-shared/service-tier.ts";

export function responsesMapping(
	model: ResponsesModel,
	options: OpenAIResponsesOptions = {},
	context?: TranscriptContext,
) {
	const plan = planResponsesRequest(model, options, context);
	const update = plan.effortUpdate;
	let toolChoice: ToolChoice<ToolSet> | undefined;
	if (typeof options.toolChoice === "string") toolChoice = options.toolChoice;
	else if (options.toolChoice?.type === "function") toolChoice = { type: "tool", toolName: options.toolChoice.name };
	let serviceTier = options.serviceTier;
	// The SDK's raw finish reason is only `incomplete_details.reason` (absent on a completed response), so the terminal
	// event's own status is kept: `completed`, or `incomplete.<reason>`.
	let terminalStatus: string | undefined;
	const reasoningSignatures = new Map<string, string>();
	// A namespace can arrive only on `output_item.done`; the SDK's tool-call part does not carry it.
	const namespaces = new Map<string, string>();
	// Tool calls added but not yet finished by `output_item.done`: their arguments may be cut off.
	const openCalls = new Map<string, string>();
	const applyNamespaces = (output: AssistantMessage) => {
		for (const block of output.content) {
			const namespace = block.type === "toolCall" ? namespaces.get(block.id) : undefined;
			if (block.type === "toolCall" && namespace !== undefined) block.namespace = namespace;
		}
	};
	const rich = responsesRich(context);
	const trackToolCalls = (raw: unknown) => {
		const event = raw as {
			type?: string;
			item?: { type?: string; id?: string; call_id?: string; name?: string; namespace?: string };
		};
		const item = event.item;
		if (!item || (item.type !== "function_call" && item.type !== "custom_tool_call")) return;
		const id = `${item.call_id}|${item.id}`;
		if (event.type === "response.output_item.added") openCalls.set(id, item.name ?? "");
		else if (event.type === "response.output_item.done") {
			openCalls.delete(id);
			if (item.namespace !== undefined) namespaces.set(id, item.namespace);
		}
	};
	const onPart: NonNullable<SdkMapping["onPart"]> = (part, output, stream) => {
		if (part.type === "raw") trackToolCalls(part.rawValue);
		if (rich(part, output, stream)) return true;
		if (part.type === "raw") {
			const event = part.rawValue as {
				type?: string;
				response?: {
					id?: string;
					status?: string;
					incomplete_details?: { reason?: string } | null;
					output?: { type?: string; id?: string; encrypted_content?: string | null }[];
				};
				item?: {
					type?: string;
					id?: string;
					content?: { type?: string; text?: string }[];
					summary?: { type?: string; text?: string }[];
				};
			};
			if (event.response?.id) output.responseId = event.response.id;
			if ((event.type === "response.completed" || event.type === "response.incomplete") && event.response?.status) {
				const reason = event.response.incomplete_details?.reason;
				terminalStatus = reason ? `${event.response.status}.${reason}` : event.response.status;
			}
			if (event.type === "response.completed" || event.type === "response.incomplete") {
				// A reasoning item whose `output_item.done` omitted encrypted_content gets it from the final response.
				for (const item of event.response?.output ?? []) {
					const known = item.type === "reasoning" && item.id ? reasoningSignatures.get(item.id) : undefined;
					if (!item.id || !known || !item.encrypted_content) continue;
					const parsed = JSON.parse(known) as { encrypted_content?: string | null };
					if (!parsed.encrypted_content)
						reasoningSignatures.set(item.id, JSON.stringify({ ...parsed, encrypted_content: item.encrypted_content }));
				}
			}
			if (event.type === "response.output_item.done" && event.item?.type === "reasoning" && event.item.id) {
				const item = event.item;
				reasoningSignatures.set(event.item.id, JSON.stringify(item));
				const block = output.content.find(
					(block) =>
						block.type === "thinking" &&
						block.thinkingSignature &&
						(JSON.parse(block.thinkingSignature) as { id?: string }).id === item.id,
				);
				if (block?.type === "thinking" && item.summary) {
					const text = item.summary.map((part) => part.text ?? "").join("\n");
					if (text.startsWith(block.thinking) && text !== block.thinking) {
						const delta = text.slice(block.thinking.length);
						block.thinking = text;
						stream.push({
							type: "thinking_delta",
							contentIndex: output.content.indexOf(block),
							delta,
							partial: output,
						});
					}
				}
			}
			if (event.type === "response.output_item.done" && event.item?.type === "message") {
				const item = event.item;
				const text = item.content
					?.filter((block) => block.type === "output_text")
					.map((block) => block.text ?? "")
					.join("");
				const index = output.content.findIndex(
					(block) => block.type === "text" && parseTextSignature(block.textSignature)?.id === item.id,
				);
				const block = output.content[index];
				if (text !== undefined && block?.type === "text" && text.startsWith(block.text) && text !== block.text) {
					const delta = text.slice(block.text.length);
					block.text = text;
					stream.push({ type: "text_delta", contentIndex: index, delta, partial: output });
				}
			}
			return true;
		}
		if (part.type === "start" && update !== undefined) output.providerThinkingLevel = update;
		if (part.type === "finish-step") {
			if (typeof part.providerMetadata?.openai?.serviceTier === "string")
				serviceTier = part.providerMetadata.openai.serviceTier as OpenAIResponsesOptions["serviceTier"];
			if (!output.responseId) output.responseId = part.response.id;
			output.rawStopReason = terminalStatus ?? part.rawFinishReason;
			if (part.response.modelId && part.response.modelId !== model.id) output.responseModel = part.response.modelId;
			return true;
		}
		if (part.type !== "finish") return false;
		// The agent runs every tool call of the final message: refuse calls whose output_item.done never arrived,
		// e.g. a non-compliant server that sent arguments without closing the item.
		if (terminalStatus === "completed" && openCalls.size > 0) {
			const [id, name] = [...openCalls.entries()][0];
			throw new Error(`OpenAI Responses stream completed with an unfinished tool call: ${name} (${id})`);
		}
		applyNamespaces(output);
		for (const block of output.content) {
			if (block.type !== "thinking" || !block.thinkingSignature) continue;
			const id = (JSON.parse(block.thinkingSignature) as { id?: string }).id;
			const signature = id ? reasoningSignatures.get(id) : undefined;
			if (signature) block.thinkingSignature = signature;
		}
		applySdkUsage(output, part.totalUsage, model);
		const raw = part.totalUsage.raw as
			| {
					input_tokens_details?: {
						cache_write_tokens_details?: { ttl_30m_tokens?: number; ttl_12h_tokens?: number };
					};
			  }
			| undefined;
		const writes = raw?.input_tokens_details?.cache_write_tokens_details;
		if (writes !== undefined) {
			output.usage.cacheWrite12h = writes.ttl_12h_tokens ?? 0;
			output.usage.cacheWrite30m = writes.ttl_30m_tokens ?? 0;
			calculateCost(model, output.usage);
		}
		applyServiceTierPricing(output.usage, serviceTier, model);
		output.stopReason =
			part.finishReason === "stop"
				? "stop"
				: part.finishReason === "length"
					? "length"
					: part.finishReason === "tool-calls"
						? "toolUse"
						: "error";
		if (output.stopReason === "error")
			output.errorMessage = `Provider finish reason: ${part.rawFinishReason ?? part.finishReason}`;
		return true;
	};
	return {
		includeRawChunks: true,
		onPart,
		augmentRequest: context ? responsesPayload(model, context, options, plan.body) : undefined,
		...(context ? responsesMessages(model, context, plan) : {}),
		providerOptions: { openai: plan.provider } as unknown as ProviderOptions,
		toolChoice,
	};
}
