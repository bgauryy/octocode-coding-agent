import type {
	Api,
	AssistantMessage,
	DocumentContent,
	ImageContent,
	Message,
	Model,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "../types.ts";
import {
	assertPendingDocumentInputSupported,
	supportsDocumentInput,
	UNSUPPORTED_DOCUMENT_PLACEHOLDER,
} from "../utils/document-input.ts";
import { assertImageRequestContext } from "../utils/image-input.ts";

/** What replaces a user image for a model without vision. */
const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";
/** What replaces a tool-result image for a model without vision. */
export const NON_VISION_TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)";
const ERROR_TOOL_IMAGE_PLACEHOLDER = "(image attached after the tool results)";
/**
 * The result of a call no result was recorded for (a crash mid-tool, a save that failed). It must not read as "did not
 * run": the tool may have finished, and a model that takes it as a failure can repeat a command or a push.
 */
const NO_RECORDED_RESULT =
	"No result was recorded for this call. It may have run: check the current state before repeating it.";

/** An error tool result split into a text-only result and the images to send after the tool results. */
interface SplitErrorToolResult {
	/** The result content with each run of images replaced by a note. */
	content: TextContent[];
	/** Text naming the tool call, to send before `images`. */
	caption: string;
	images: ImageContent[];
}

/**
 * Split the images out of an error tool result, for APIs that reject images in error results
 * (Anthropic, and Claude on Bedrock). Send the returned content as the tool result and the caption and
 * images after all tool results of the turn, in the same user message. Returns undefined for results
 * that need no split (#10794).
 */
export function splitErrorToolResultImages(msg: ToolResultMessage): SplitErrorToolResult | undefined {
	if (!msg.isError) return undefined;
	const images = msg.content.filter((block): block is ImageContent => block.type === "image");
	if (images.length === 0) return undefined;
	return {
		content: replaceImagesWithPlaceholder(msg.content, ERROR_TOOL_IMAGE_PLACEHOLDER),
		caption: `Images from the error result of tool call ${msg.toolCallId} (${msg.toolName}):`,
		images,
	};
}

function replaceDocumentsWithPlaceholder(messages: Message[], model: Model<Api>): Message[] {
	if (supportsDocumentInput(model)) return messages;
	return messages.map((msg) =>
		msg.role === "user" && Array.isArray(msg.content)
			? {
					...msg,
					content: msg.content.map((block) =>
						block.type === "document" ? { type: "text" as const, text: UNSUPPORTED_DOCUMENT_PLACEHOLDER } : block,
					),
				}
			: msg,
	);
}

function replaceImagesWithPlaceholder<T extends TextContent | ImageContent | DocumentContent>(
	content: T[],
	placeholder: string,
): Exclude<T, ImageContent>[] {
	const result: Exclude<T, ImageContent>[] = [];
	let previousWasPlaceholder = false;

	for (const block of content) {
		if (block.type === "image") {
			if (!previousWasPlaceholder) {
				result.push({ type: "text", text: placeholder } as Exclude<T, ImageContent>);
			}
			previousWasPlaceholder = true;
			continue;
		}

		result.push(block as Exclude<T, ImageContent>);
		previousWasPlaceholder = block.type === "text" && block.text === placeholder;
	}

	return result;
}

function downgradeUnsupportedImages<TApi extends Api>(messages: Message[], model: Model<TApi>): Message[] {
	if (model.input.includes("image")) {
		return messages;
	}

	return messages.map((msg) => {
		if (msg.role === "user" && Array.isArray(msg.content)) {
			return {
				...msg,
				content: replaceImagesWithPlaceholder(msg.content, NON_VISION_USER_IMAGE_PLACEHOLDER),
			};
		}

		if (msg.role === "toolResult") {
			return {
				...msg,
				content: replaceImagesWithPlaceholder(msg.content, NON_VISION_TOOL_IMAGE_PLACEHOLDER),
			};
		}

		return msg;
	});
}

/**
 * Normalize tool call ID for cross-provider compatibility.
 * OpenAI Responses API generates IDs that are 450+ chars with special characters like `|`.
 * Anthropic APIs require IDs matching ^[a-zA-Z0-9_-]+$ (max 64 chars).
 */
export function transformMessages<TApi extends Api>(
	messages: Message[],
	model: Model<TApi>,
	normalizeToolCallId?: (id: string, model: Model<TApi>, source: AssistantMessage) => string,
): Message[] {
	// Build a map of original tool call IDs to normalized IDs
	const toolCallIdMap = new Map<string, string>();
	// Normalize null/undefined content from untyped callers (custom tools, hand-built
	// histories, old session files) so downstream code can rely on the type contract.
	const normalizedMessages = messages.map((msg) => (msg.content == null ? { ...msg, content: [] } : msg));
	assertImageRequestContext(model, normalizedMessages);
	assertPendingDocumentInputSupported(model, normalizedMessages);
	const imageAwareMessages = downgradeUnsupportedImages(
		replaceDocumentsWithPlaceholder(normalizedMessages, model),
		model,
	);

	// First pass: transform messages (unsupported image downgrade, thinking blocks, tool call ID normalization)
	const transformed = imageAwareMessages.map((msg) => {
		// System and user messages pass through unchanged
		if (msg.role === "system" || msg.role === "user") {
			return msg;
		}

		// Handle toolResult messages - normalize toolCallId if we have a mapping
		if (msg.role === "toolResult") {
			const normalizedId = toolCallIdMap.get(msg.toolCallId);
			if (normalizedId && normalizedId !== msg.toolCallId) {
				return { ...msg, toolCallId: normalizedId };
			}
			return msg;
		}

		// Assistant messages need transformation check
		if (msg.role === "assistant") {
			const assistantMsg = msg;
			const isSameModel =
				assistantMsg.provider === model.provider && assistantMsg.api === model.api && assistantMsg.model === model.id;

			const replaysSignedThinkingAcrossModels =
				assistantMsg.provider === model.provider &&
				assistantMsg.api === model.api &&
				model.api === "anthropic-messages";

			const transformedContent = assistantMsg.content.flatMap((block) => {
				if (block.type === "thinking") {
					// Thinking from another model is dropped, because signatures and encrypted reasoning are
					// usually valid for the producing model only, and readable thinking sent as text reads as
					// visible reply. Anthropic Messages accepts signed blocks across Claude models on one
					// provider (measured live, both directions), so those replay.
					if (!isSameModel && !replaysSignedThinkingAcrossModels) return [];
					// Keep redacted and signed blocks even if the thinking text is empty
					// (OpenAI encrypted reasoning); they are needed for replay.
					if (block.redacted || block.thinkingSignature) return block;
					if (!block.thinking || block.thinking.trim() === "") return [];
					return block;
				}

				if (block.type === "text") {
					if (isSameModel) return block;
					return {
						type: "text" as const,
						text: block.text,
					};
				}

				if (block.type === "toolCall") {
					const toolCall = block;
					let normalizedToolCall: ToolCall = toolCall;

					if (!isSameModel && toolCall.thoughtSignature) {
						normalizedToolCall = { ...toolCall };
						delete (normalizedToolCall as { thoughtSignature?: string }).thoughtSignature;
					}

					if (!isSameModel && normalizeToolCallId) {
						const normalizedId = normalizeToolCallId(toolCall.id, model, assistantMsg);
						if (normalizedId !== toolCall.id) {
							toolCallIdMap.set(toolCall.id, normalizedId);
							normalizedToolCall = { ...normalizedToolCall, id: normalizedId };
						}
					}

					return normalizedToolCall;
				}
				if (!["image", "media", "resource", "unsupported"].includes(block.type)) return [];
				// Generated artifacts remain in the transcript. Only Google accepts them as model-role input;
				// other providers receive an explicit description instead of unsupported wire content.
				if (isSameModel && model.api.startsWith("google-") && block.type !== "unsupported") return block;
				return {
					type: "text" as const,
					text:
						block.type === "unsupported"
							? block.text
							: block.type === "resource"
								? (block.text ?? block.name ?? block.uri)
								: `[Assistant generated ${block.type}: ${block.mimeType}]`,
				};
			});

			return {
				...assistantMsg,
				content: transformedContent,
			};
		}
		return msg;
	});

	// Second pass: insert synthetic tool results for orphaned tool calls
	// This preserves thinking signatures and satisfies API requirements
	const result: Message[] = [];
	let pendingToolCalls: ToolCall[] = [];
	let existingToolResultIds = new Set<string>();
	// System messages are transparent to tool-call accounting: one that lands between a tool
	// call and its results is held back and emitted after the results (synthetic ones
	// included), so it never causes a duplicate result for a call that is answered later.
	const heldSystemMessages: Message[] = [];
	// Results answering a skipped (errored/aborted) assistant message would be orphans: providers reject them.
	const skippedToolCallIds = new Set<string>();
	// Calls of kept assistant messages seen so far; a result for any other id has no call and providers reject it.
	const seenToolCallIds = new Set<string>();
	const closePendingToolCalls = () => {
		if (pendingToolCalls.length > 0) {
			for (const tc of pendingToolCalls) {
				if (!existingToolResultIds.has(tc.id)) {
					result.push({
						role: "toolResult",
						toolCallId: tc.id,
						toolName: tc.name,
						content: [{ type: "text", text: NO_RECORDED_RESULT }],
						isError: true,
						timestamp: Date.now(),
					});
				}
			}
			pendingToolCalls = [];
			existingToolResultIds = new Set();
		}
		result.push(...heldSystemMessages);
		heldSystemMessages.length = 0;
	};

	for (let i = 0; i < transformed.length; i++) {
		const msg = transformed[i];

		if (msg.role === "assistant") {
			// If we have pending orphaned tool calls from a previous assistant, insert synthetic results now
			closePendingToolCalls();

			// Skip errored/aborted assistant messages entirely.
			// These are incomplete turns that shouldn't be replayed:
			// - May have partial content (reasoning without message, incomplete tool calls)
			// - Replaying them can cause API errors (e.g., OpenAI "reasoning without following item")
			// - The model should retry from the last valid state
			const assistantMsg = msg;
			if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
				for (const block of assistantMsg.content) {
					if (block.type === "toolCall") skippedToolCallIds.add(block.id);
				}
				continue;
			}

			const toolCalls = assistantMsg.content.filter((b) => b.type === "toolCall");
			for (const tc of toolCalls) seenToolCallIds.add(tc.id);
			if (toolCalls.length > 0) {
				pendingToolCalls = toolCalls;
				existingToolResultIds = new Set();
			}

			result.push(msg);
		} else if (msg.role === "toolResult") {
			if (skippedToolCallIds.has(msg.toolCallId) || !seenToolCallIds.has(msg.toolCallId)) continue;
			existingToolResultIds.add(msg.toolCallId);
			result.push(msg);
		} else if (msg.role === "system") {
			if (pendingToolCalls.length > 0) {
				heldSystemMessages.push(msg);
			} else {
				result.push(msg);
			}
		} else if (msg.role === "user") {
			// A new user turn interrupts tool flow - insert synthetic results for orphaned calls
			closePendingToolCalls();
			result.push(msg);
		} else {
			result.push(msg);
		}
	}

	// If the conversation ends with unresolved tool calls, synthesize results now.
	closePendingToolCalls();

	return result;
}
