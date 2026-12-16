import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { EmbedKind } from "./embedder.ts";
import { embedLocal } from "./local-model.ts";

/**
 * The embedding process's program (`embed-process.ts` forks it through `worker-entry.ts`): one request in, one reply
 * out over the IPC channel. The model's failures reply with an error; a native abort ends this process, which the host
 * survives. It ends with the host: when the channel closes, nothing is left to answer.
 */
export function serveEmbedChild(): void {
	process.on("disconnect", () => process.exit(0));
	process.on(
		"message",
		(message: { id: number; embed: { model: string; cacheDir: string; texts: string[]; kind: EmbedKind } }) => {
			const { model, cacheDir, texts, kind } = message.embed;
			embedLocal(model, cacheDir, texts, kind).then(
				(vectors) => process.send?.({ id: message.id, ok: true, vectors }),
				(error: unknown) => process.send?.({ id: message.id, ok: false, error: errorMessage(error) }),
			);
		},
	);
}
