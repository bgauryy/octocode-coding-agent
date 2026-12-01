import type { Api, Model } from "../../src/types.ts";
import type { ModelsDevModel } from "./types.ts";

/**
 * Models the vendor has retired or announced a shutdown for, which models.dev still lists as current. Keys are
 * `provider/id`; models.dev's own `status: deprecated` covers the rest.
 *
 * Google AI Studio deprecations (https://aistudio.google.com/docs/deprecations):
 * - `gemini-2.5-pro` and `gemini-2.5-flash`: deprecated, shutdown date 2026-12-01 (auto-routed to 3.8-flash / 3.5-flash-lite).
 * - `gemini-4-neon` (released 2026-11-18) and `gemini-4-hydrogen` (released 2026-11-12): active GA, no shutdown date announced.
 */
const VENDOR_DEPRECATED_MODELS: ReadonlySet<string> = new Set([
	"google/gemini-2.5-pro",
	"google/gemini-2.5-flash",
	"google-vertex/gemini-2.5-pro",
	"google-vertex/gemini-2.5-flash",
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
