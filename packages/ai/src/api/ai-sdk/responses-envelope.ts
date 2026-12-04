import type { TranscriptContext } from "../../types.ts";
import type { ResponsesModel } from "./responses-model.ts";
import { responsesReplayMessages } from "./responses-messages.ts";
import { parseTextSignature } from "../openai-responses-shared/text-signature.ts";
import { fastHash } from "../../utils/hash.ts";

/**
 * Mechanics, not policy: puts back the replay envelope the SDK drops. Nothing here decides a request field.
 */
export function restoreResponsesReplayEnvelope(
	body: Record<string, any>,
	model: ResponsesModel,
	context: TranscriptContext,
): void {
	// With store:false the SDK omits replay item IDs and serializes assistant text as a string.
	// Restore the stable message envelope used by cached transcript prefixes.
	if (Array.isArray(body.input)) {
		const texts: { id: string }[] = [];
		const calls: { id?: string; namespace?: string }[] = [];
		const replay = responsesReplayMessages(model, context);
		for (const [index, message] of replay.entries()) {
			if (message.role !== "assistant") continue;
			let textIndex = 0;
			for (const block of message.content) {
				if (block.type === "text") {
					const signature = parseTextSignature(block.textSignature);
					const position = index - (replay[0]?.role === "system" ? 1 : 0);
					const fallback = `msg_pi_${position}${textIndex === 0 ? "" : `_${textIndex}`}`;
					const id = signature?.id ?? fallback;
					texts.push({ id: id.length > 64 ? `msg_${fastHash(id)}` : id });
					textIndex++;
				} else if (block.type === "toolCall") {
					const itemId = block.id.split("|")[1];
					const differentModel =
						message.provider === model.provider && message.api === model.api && message.model !== model.id;
					const sameModel = !differentModel && message.provider === model.provider && message.api === model.api;
					calls.push({
						id: !differentModel ? itemId : undefined,
						namespace: sameModel ? block.namespace : undefined,
					});
				}
			}
		}
		let textIndex = 0;
		let callIndex = 0;
		for (const item of body.input) {
			if (item.role === "assistant" && typeof item.content === "string") {
				const metadata = texts[textIndex++];
				item.type = "message";
				item.status = "completed";
				if (metadata) item.id = metadata.id;
				item.content = [{ type: "output_text", text: item.content, annotations: [] }];
			} else if (item.type === "function_call" || item.type === "custom_tool_call") {
				const metadata = calls[callIndex++];
				// function_call ids must be fc_* and custom_tool_call ids ctc_*; any other id is not replayed.
				const prefix = item.type === "function_call" ? "fc_" : "ctc_";
				if (metadata?.id?.startsWith(prefix)) item.id = metadata.id;
				// The SDK writes a namespace on function calls only.
				if (item.type === "custom_tool_call" && metadata?.namespace !== undefined) item.namespace = metadata.namespace;
			}
		}
	}
}
