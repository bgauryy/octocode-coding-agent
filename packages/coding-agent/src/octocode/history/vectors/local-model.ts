import { traitsOf } from "./models.ts";
import type { EmbedKind } from "./embedder.ts";

/**
 * The local model, loaded in the archive-index worker only (`index/service.ts`): `@huggingface/transformers` is imported
 * on the first embed, so a session that never embeds never loads it, and the int8 model downloads into `cacheDir` once.
 */

type Extractor = (
	texts: string[],
	options: { pooling: "cls" | "mean"; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>;

const loaded = new Map<string, Promise<Extractor>>();

function load(model: string, cacheDir: string): Promise<Extractor> {
	const key = `${cacheDir}\0${model}`;
	let held = loaded.get(key);
	if (!held) {
		held = (async () => {
			const { env, pipeline } = await import("@huggingface/transformers");
			env.cacheDir = cacheDir;
			return (await pipeline("feature-extraction", model, { dtype: "q8" })) as unknown as Extractor;
		})();
		// A failed load is retried by the next request, not remembered.
		held.catch(() => loaded.delete(key));
		loaded.set(key, held);
	}
	return held;
}

/** Embeds `texts` with `model`; one normalized vector each. */
export async function embedLocal(
	model: string,
	cacheDir: string,
	texts: readonly string[],
	kind: EmbedKind,
): Promise<Float32Array[]> {
	const extractor = await load(model, cacheDir);
	const traits = traitsOf(model);
	const input = texts.map((text) => (kind === "query" ? `${traits.queryPrefix}${text}` : text));
	const out = await extractor(input, { pooling: traits.pooling, normalize: true });
	const dim = out.dims[out.dims.length - 1];
	return input.map((_, at) => out.data.slice(at * dim, (at + 1) * dim));
}
