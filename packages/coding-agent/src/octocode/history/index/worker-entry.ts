/**
 * The archive-index worker's program, from source; the Node bundle ships it built on its own as
 * `archive-index-worker.js` (`client.ts`), so the worker loads the index code, not the whole bundle.
 */
import { parentPort, workerData } from "node:worker_threads";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { CollectVectorsInput } from "../vectors/collect-worker.ts";
import type { EmbedKind } from "../vectors/embedder.ts";
import { IndexCancelled, type IndexRequest, IndexService } from "./service.ts";

const port = parentPort!;
const service = new IndexService((workerData as { file: string }).file, { yields: false });
interface EmbedMessage {
	id: number;
	embed: { model: string; cacheDir: string; texts: string[]; kind: EmbedKind };
}
interface CollectMessage {
	id: number;
	collect: { input: CollectVectorsInput; cancel: SharedArrayBuffer };
}

port.on(
	"message",
	(message: { id: number; request: IndexRequest } | EmbedMessage | CollectMessage | { close: true }) => {
		if ("close" in message) {
			void service.close().then(() => port.close());
			return;
		}
		if ("embed" in message) {
			const { model, cacheDir, texts, kind } = message.embed;
			service.embed(model, cacheDir, texts, kind).then(
				(vectors) => port.postMessage({ id: message.id, ok: true, vectors }),
				(error: unknown) => port.postMessage({ id: message.id, ok: false, error: errorMessage(error) }),
			);
			return;
		}
		if ("collect" in message) {
			service.collectVectors(message.collect.input, message.collect.cancel).then(
				(collected) => port.postMessage({ id: message.id, ok: true, collected }),
				(error: unknown) =>
					port.postMessage({
						id: message.id,
						ok: false,
						cancelled: error instanceof IndexCancelled,
						error: errorMessage(error),
					}),
			);
			return;
		}
		service.run(message.request).then(
			(scored) => port.postMessage({ id: message.id, ok: true, scored }),
			(error: unknown) =>
				port.postMessage({
					id: message.id,
					ok: false,
					cancelled: error instanceof IndexCancelled,
					error: errorMessage(error),
				}),
		);
	},
);
port.postMessage({ ready: true });
