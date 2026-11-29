import { embedInWorker } from "../index/client.ts";
import { type Embedder, registerRealEmbedder } from "./embedder.ts";

/** The real embedder: the local model in the archive-index worker. A failure (offline, no download) rejects; callers recall by words. */
registerRealEmbedder((model): Embedder => ({
	model,
	embed: (texts, kind, signal) => embedInWorker(model, texts, kind, signal ? { signal } : {}),
}));
