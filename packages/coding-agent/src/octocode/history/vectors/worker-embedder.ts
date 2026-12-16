import { type Embedder, registerRealEmbedder } from "./embedder.ts";
import { embedInProcess } from "./embed-process.ts";

/** The real embedder: the local model in its own process (`embed-process.ts`). A failure (offline, no download, a crash) rejects; callers recall by words. */
registerRealEmbedder((model): Embedder => ({
	model,
	embed: (texts, kind, signal) => embedInProcess(model, texts, kind, signal ? { signal } : {}),
}));
