import type { Model } from "../../types.ts";
import type { JsonObject } from "../../types/json.ts";
import { isOpenRouterModel } from "../../utils/provider-profile.ts";

/**
 * The `file-parser` plugin entry for an OpenRouter request that carries a file part, or undefined. OpenRouter sends
 * the PDF natively when the model reads files and otherwise parses it with the named engine; `cloudflare-ai` is the
 * free one that converts to Markdown (engines: cloudflare-ai, mistral-ocr, native; `pdf-text` redirects to
 * cloudflare-ai; https://openrouter.ai/docs/features/multimodal/pdfs).
 */
export function fileParserPlugin(
	model: Model<"openai-completions">,
	body: Record<string, unknown>,
): JsonObject | undefined {
	if (!isOpenRouterModel(model) || !Array.isArray(body.messages)) return undefined;
	const hasFile = body.messages.some(
		(message: { content?: unknown }) =>
			Array.isArray(message.content) && message.content.some((part: { type?: string }) => part?.type === "file"),
	);
	return hasFile ? { id: "file-parser", pdf: { engine: "cloudflare-ai" } } : undefined;
}
