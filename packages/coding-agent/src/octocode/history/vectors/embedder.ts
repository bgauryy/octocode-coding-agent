import type { VectorSettings } from "./settings.ts";

/**
 * The narrow interface semantic recall embeds through: the real one runs a local model in the archive-index worker
 * (`worker-embedder.ts`); tests and the eval inject a deterministic one with `useEmbedder`, so nothing but an explicit
 * opt-in ever downloads a model.
 */

export type EmbedKind = "passage" | "query";

export interface Embedder {
	/** Names the vector space; vectors of other models are never compared. */
	model: string;
	/** One L2-normalized vector per text, in order. Rejects when the model cannot run (offline, download failed). */
	embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<Float32Array[]>;
}

/** The environment opt-in that lets a test process use the real model (the spike and its eval run). */
export const REAL_EMBEDDER_ENV = "OCTOCODE_RECALL_REAL_EMBEDDER";

type Factory = (model: string) => Embedder;

let injected: Embedder | undefined;
let real: Factory | undefined;

/** Replaces every embedder with `embedder` (undefined removes it); returns what it replaced. */
export function useEmbedder(embedder: Embedder | undefined): Embedder | undefined {
	const before = injected;
	injected = embedder;
	return before;
}

/** Registers how the real embedder for a model id is made (`worker-embedder.ts`). */
export function registerRealEmbedder(factory: Factory): void {
	real = factory;
}

/** After a failure the real embedder is not tried again for this long (offline, a failed download). */
const RETRY_AFTER_MS = 5 * 60_000;
let failedAt = Number.NEGATIVE_INFINITY;

/** Notes that the real embedder failed: recall uses words only until `RETRY_AFTER_MS` has passed. */
export function embedderFailed(now = Date.now()): void {
	failedAt = now;
}

/** Forgets a failure (tests). */
export function resetEmbedderFailure(): void {
	failedAt = Number.NEGATIVE_INFINITY;
}

const underTest = (): boolean => Boolean(process.env.VITEST) && process.env[REAL_EMBEDDER_ENV] !== "1";

/**
 * The embedder `settings` ask for, or undefined when semantic recall is off, this is a test process without an injected
 * embedder, or no real one is registered: every caller then recalls by words only.
 */
export function activeEmbedder(settings: VectorSettings): Embedder | undefined {
	if (!settings.enabled) return undefined;
	if (injected) return injected;
	if (underTest()) return undefined;
	if (Date.now() - failedAt < RETRY_AFTER_MS) return undefined;
	return real?.(settings.model);
}
