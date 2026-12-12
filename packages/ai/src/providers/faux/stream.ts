import { createAbortError, sleepUnlessAborted } from "../../utils/abort.ts";
import type { AssistantMessage, AssistantMessageEventStream } from "../../types.ts";
import { createAbortedMessage, estimateTokens } from "./messages.ts";

function* splitStringByTokenSize(text: string, minTokenSize: number, maxTokenSize: number): Generator<string> {
	if (!text) yield "";
	for (let index = 0; index < text.length;) {
		const tokenSize = minTokenSize + Math.floor(Math.random() * (maxTokenSize - minTokenSize + 1));
		const charSize = Math.max(1, tokenSize * 4);
		yield text.slice(index, index + charSize);
		index += charSize;
	}
}

export async function streamWithDeltas(
	stream: AssistantMessageEventStream,
	message: AssistantMessage,
	minTokenSize: number,
	maxTokenSize: number,
	tokensPerSecond: number | undefined,
	signal: AbortSignal | undefined,
): Promise<void> {
	const partial: AssistantMessage = { ...message, content: [], stopReason: "pending" };
	const stopped = () => {
		if (!signal?.aborted) return false;
		const aborted = createAbortedMessage(partial);
		stream.push({ type: "error", reason: "aborted", error: aborted });
		stream.end(aborted);
		return true;
	};
	if (stopped()) return;
	stream.push({ type: "start", partial: { ...partial } });

	for (let index = 0; index < message.content.length; index++) {
		if (stream.pendingDelivery) await stream.pendingDelivery;
		if (stopped()) return;
		const block = message.content[index];
		let input: string;
		if (block.type === "thinking") {
			partial.content = [...partial.content, { type: "thinking", thinking: "" }];
			stream.push({ type: "thinking_start", contentIndex: index, partial: { ...partial } });
			input = block.thinking;
		} else if (block.type === "text") {
			partial.content = [...partial.content, { type: "text", text: "" }];
			stream.push({ type: "text_start", contentIndex: index, partial: { ...partial } });
			input = block.text;
		} else if (block.type === "toolCall") {
			partial.content = [...partial.content, { type: "toolCall", id: block.id, name: block.name, arguments: {} }];
			stream.push({ type: "toolcall_start", contentIndex: index, partial: { ...partial } });
			input = JSON.stringify(block.arguments);
		} else {
			partial.content = [...partial.content, block];
			stream.push({ type: "content_update", contentIndex: index, partial: { ...partial } });
			continue;
		}
		const current = partial.content[index];
		for (const delta of splitStringByTokenSize(input, minTokenSize, maxTokenSize)) {
			if (stream.pendingDelivery) await stream.pendingDelivery;
			if (stopped()) return;
			if (tokensPerSecond && tokensPerSecond > 0) {
				try {
					await sleepUnlessAborted((estimateTokens(delta) / tokensPerSecond) * 1000, signal, createAbortError);
				} catch (error) {
					if (!stopped()) throw error;
					return;
				}
			} else await new Promise<void>((resolve) => queueMicrotask(resolve));
			if (stopped()) return;
			if (current.type === "text") current.text += delta;
			else if (current.type === "thinking") current.thinking += delta;
			stream.push({
				type: block.type === "thinking" ? "thinking_delta" : block.type === "text" ? "text_delta" : "toolcall_delta",
				contentIndex: index,
				delta,
				partial: { ...partial },
			});
		}
		if (stream.pendingDelivery) await stream.pendingDelivery;
		if (stopped()) return;
		if (block.type === "toolCall") {
			if (current.type === "toolCall") current.arguments = block.arguments;
			stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: { ...partial } });
		} else {
			stream.push({
				type: block.type === "text" ? "text_end" : "thinking_end",
				contentIndex: index,
				content: input,
				partial: { ...partial },
			});
		}
	}

	if (message.stopReason === "pending") {
		throw new Error("Faux response ended without a stop reason");
	}
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		stream.push({ type: "error", reason: message.stopReason, error: message });
		stream.end(message);
		return;
	}

	stream.push({ type: "done", reason: message.stopReason, message });
	stream.end(message);
}
