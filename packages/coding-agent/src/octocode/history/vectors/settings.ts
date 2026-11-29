import { SETTINGS_DEFAULTS } from "../../../core/settings-defaults.ts";
import type { Settings } from "../../../core/settings-schema.ts";

/** Whether semantic recall runs, and the model it embeds with (`memory.embeddings`, `memory.embeddingModel`). */
export interface VectorSettings {
	enabled: boolean;
	model: string;
}

let source: (() => Pick<Settings, "memory"> | undefined) | undefined;

/** Names where the settings are read from at each use (the archive tool registers the session's settings). */
export function useVectorSettings(read: (() => Pick<Settings, "memory"> | undefined) | undefined): void {
	source = read;
}

/** The settings now in force, defaults filled in. */
export function vectorSettings(): VectorSettings {
	const memory = { ...SETTINGS_DEFAULTS.memory, ...source?.()?.memory };
	return { enabled: memory.embeddings, model: memory.embeddingModel };
}
