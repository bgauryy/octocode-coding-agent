import { availableParallelism } from "node:os";
import { isOfflineModeEnabled } from "../../../utils/env-flag.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { EmbedKind } from "./embedder.ts";
import { traitsOf } from "./models.ts";
import { platformLabel, UNSUPPORTED } from "./status.ts";

/**
 * The local model, loaded in the archive-index worker only (`index/service.ts`). `@huggingface/transformers` ships with
 * Octocode but is imported on the first embed, so a session that never embeds never loads it, and a platform whose
 * onnxruntime-node binary is missing (it ships darwin-arm64, linux-x64, linux-arm64, win32-x64 and win32-arm64) fails
 * that one import, not the install or the process: the failure reads `unsupported on <platform>-<arch>` and recall stays
 * on words. The int8 model downloads into `cacheDir` once.
 */

interface OnnxSessionOptions {
	intraOpNumThreads?: number;
	interOpNumThreads?: number;
	enableCpuMemArena?: boolean;
}

interface Transformers {
	env: { cacheDir: string };
	pipeline(
		task: string,
		model: string,
		options: { dtype: string; local_files_only: boolean; session_options?: OnnxSessionOptions },
	): Promise<unknown>;
}

type Extractor = (
	texts: string[],
	options: { pooling: "cls" | "mean"; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>;

const loaded = new Map<string, Promise<Extractor>>();

const importRuntime = (): Promise<Transformers> => import("@huggingface/transformers") as Promise<Transformers>;

function load(model: string, cacheDir: string, loadRuntime: () => Promise<Transformers>): Promise<Extractor> {
	const key = `${cacheDir}\0${model}`;
	let held = loaded.get(key);
	if (!held) {
		held = (async () => {
			let runtime: Transformers;
			try {
				runtime = await loadRuntime();
			} catch (error) {
				throw new Error(`${UNSUPPORTED}${platformLabel()} (${errorMessage(error)})`, { cause: error });
			}
			runtime.env.cacheDir = cacheDir;
			return (await runtime.pipeline("feature-extraction", model, {
				dtype: "q8",
				local_files_only: isOfflineModeEnabled(),
				session_options: {
					intraOpNumThreads: Math.max(1, Math.min(2, availableParallelism())),
					interOpNumThreads: 1,
					enableCpuMemArena: false,
				},
			})) as Extractor;
		})();
		// A failed load is retried by the next request, not remembered.
		held.catch(() => loaded.delete(key));
		loaded.set(key, held);
	}
	return held;
}

/** Embeds `texts` with `model`; one normalized vector each. `loadRuntime` replaces the import (tests). */
export async function embedLocal(
	model: string,
	cacheDir: string,
	texts: readonly string[],
	kind: EmbedKind,
	loadRuntime: () => Promise<Transformers> = importRuntime,
): Promise<Float32Array[]> {
	const extractor = await load(model, cacheDir, loadRuntime);
	const traits = traitsOf(model);
	const prefix = kind === "query" ? traits.queryPrefix : traits.passagePrefix;
	const input = texts.map((text) => `${prefix}${text}`);
	const out = await extractor(input, { pooling: traits.pooling, normalize: true });
	const dim = out.dims[out.dims.length - 1];
	return input.map((_, at) => out.data.slice(at * dim, (at + 1) * dim));
}
