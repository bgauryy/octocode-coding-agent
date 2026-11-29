import type { AnyModel, Message } from "../types.ts";
import { assertImageInputSupported } from "./image-input.ts";

type DocumentInputModel = Pick<AnyModel, "api" | "provider" | "id" | "input">;

/** What replaces a document in a turn that already ran, for a model that cannot read documents. */
export const UNSUPPORTED_DOCUMENT_PLACEHOLDER = "(document omitted: model does not support documents)";

/** Wire APIs whose vision models read PDFs natively. */
const NATIVE_DOCUMENT_APIS: ReadonlySet<string> = new Set([
	"anthropic-messages",
	"openai-responses",
	"azure-openai-responses",
	"google-generative-ai",
	"google-vertex",
	"bedrock-converse-stream",
]);

/** Gateways that accept a PDF as a chat `file` part and parse it for models that cannot. */
const PDF_GATEWAY_PROVIDERS: ReadonlySet<string> = new Set(["openrouter"]);

/**
 * Whether the model can be sent a document: an explicit `pdf` input modality wins; otherwise vision models on a
 * native-document wire API, and OpenRouter models, which parse the PDF themselves.
 */
export function supportsDocumentInput(model: DocumentInputModel): boolean {
	const input: readonly string[] = model.input;
	if (input.includes("pdf")) return true;
	if (PDF_GATEWAY_PROVIDERS.has(model.provider)) return true;
	return NATIVE_DOCUMENT_APIS.has(model.api) && input.includes("image");
}

function assertDocumentInputSupported(
	model: DocumentInputModel | undefined,
	content: readonly { type: string }[],
): void {
	if (!content.some((part) => part.type === "document")) return;
	if (!model) throw new Error("Select a model that accepts documents before sending a document.");
	if (!supportsDocumentInput(model))
		throw new Error(
			`${model.provider}/${model.id} does not accept documents. Select a model that reads PDFs or remove the attachment.`,
		);
}

/** Reject unprocessed user documents; older turns are replayed with a note instead. */
export function assertPendingDocumentInputSupported(model: DocumentInputModel, messages: readonly Message[]): void {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") break;
		if (message.role === "user" && Array.isArray(message.content)) assertDocumentInputSupported(model, message.content);
	}
}

/** Rejects a prompt attachment the model cannot take: an image or a document. */
export function assertAttachmentsSupported(
	model: (DocumentInputModel & Pick<AnyModel, "inputLimits">) | undefined,
	attachments: readonly { type: string }[],
): void {
	assertImageInputSupported(model, attachments);
	assertDocumentInputSupported(model, attachments);
}
