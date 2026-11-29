import type { Api, Model } from "../../src/types.ts";
import type { ModelsDevModel } from "./types.ts";

/**
 * Models the vendor has retired or announced a shutdown for, which models.dev still lists as current. Keys are
 * `provider/id`; models.dev's own `status: deprecated` covers the rest.
 */
const VENDOR_DEPRECATED_MODELS: ReadonlySet<string> = new Set([
	"google/gemini-4-hydrogen",
	"google/gemini-4-neon",
	"google-vertex/gemini-4-hydrogen",
	"google-vertex/gemini-4-neon",
	"anthropic/claude-opus-4-5",
	"anthropic/claude-opus-4-5-20251101",
]);

/** Lifecycle status and PDF input, from the models.dev listing of the same provider and id when one exists. */
export function applyLifecycleMetadata(model: Model<Api>, listing: ModelsDevModel | undefined): void {
	if (listing?.status === "deprecated" || VENDOR_DEPRECATED_MODELS.has(`${model.provider}/${model.id}`)) {
		model.status = "deprecated";
	}
	if (listing?.modalities?.input?.includes("pdf")) model.pdfInput = true;
}
