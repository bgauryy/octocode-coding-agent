import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { hashOf } from "../../../src/octocode/history/vectors/doc.ts";
import { embedLocal } from "../../../src/octocode/history/vectors/local-model.ts";

/**
 * What each model is fed, per its model card: the query and passage prefixes and the pooling. A fake runtime records the
 * texts and options the pipeline receives; no model downloads.
 */
function fakeRuntime() {
	const seen: Array<{ model: string; dtype: string; texts: string[]; pooling: string; normalize: boolean }> = [];
	const runtime = {
		env: { cacheDir: "" },
		pipeline:
			async (_task: string, model: string, options: { dtype: string }) =>
			async (texts: string[], call: { pooling: "cls" | "mean"; normalize: boolean }) => {
				seen.push({ model, dtype: options.dtype, texts, ...call });
				return { data: new Float32Array(texts.length * 2), dims: [texts.length, 2] };
			},
	};
	return { seen, load: async () => runtime };
}

const ARCTIC_V1 = "Represent this sentence for searching relevant passages: ";

describe.each([
	["Snowflake/snowflake-arctic-embed-s", ARCTIC_V1, "", "cls"],
	["Snowflake/snowflake-arctic-embed-xs", ARCTIC_V1, "", "cls"],
	["Snowflake/snowflake-arctic-embed-m-v1.5", ARCTIC_V1, "", "cls"],
	["Snowflake/snowflake-arctic-embed-m-v2.0", "query: ", "", "cls"],
	["Snowflake/snowflake-arctic-embed-l-v2.0", "query: ", "", "cls"],
	["BAAI/bge-small-en-v1.5", ARCTIC_V1, "", "cls"],
	["Xenova/bge-m3", "", "", "cls"],
	["nomic-ai/nomic-embed-text-v1.5", "search_query: ", "search_document: ", "mean"],
	["Xenova/multilingual-e5-small", "query: ", "passage: ", "mean"],
	["Xenova/e5-small-v2", "query: ", "passage: ", "mean"],
	["Xenova/all-MiniLM-L6-v2", "", "", "mean"],
])("%s", (model, queryPrefix, passagePrefix, pooling) => {
	it("gets the query and passage prefixes and the pooling its model card names, normalized, from the int8 file", async () => {
		const { seen, load } = fakeRuntime();
		const cacheDir = `/cache/${model}`;
		await embedLocal(model, cacheDir, ["the OAuth callback"], "query", load);
		await embedLocal(model, cacheDir, ["login flow notes"], "passage", load);
		expect(seen).toEqual([
			{ model, dtype: "q8", texts: [`${queryPrefix}the OAuth callback`], pooling, normalize: true },
			{ model, dtype: "q8", texts: [`${passagePrefix}login flow notes`], pooling, normalize: true },
		]);
	});
});

describe("stored vectors after a model's handling is corrected", () => {
	const legacy = (model: string, text: string) =>
		createHash("sha1").update(model).update("\0").update(text).digest("hex").slice(0, 20);

	it("keeps the default model's vectors: their hash is what it always was, so nothing re-embeds", () => {
		expect(hashOf("Snowflake/snowflake-arctic-embed-s", "a note")).toBe(
			legacy("Snowflake/snowflake-arctic-embed-s", "a note"),
		);
		expect(hashOf("BAAI/bge-small-en-v1.5", "a note")).toBe(legacy("BAAI/bge-small-en-v1.5", "a note"));
	});

	it("re-embeds a corrected model's vectors: their hash no longer matches what was stored", () => {
		for (const model of [
			"nomic-ai/nomic-embed-text-v1.5",
			"Xenova/bge-m3",
			"Snowflake/snowflake-arctic-embed-m-v2.0",
			"Xenova/multilingual-e5-small",
		])
			expect(hashOf(model, "a note")).not.toBe(legacy(model, "a note"));
	});
});

it("allows cached inference offline and forbids remote model files", async () => {
	const { load } = fakeRuntime();
	const runtime = await load();
	const pipeline = vi.spyOn(runtime, "pipeline");
	vi.stubEnv("OCTOCODE_OFFLINE", "yes");
	try {
		const vectors = await embedLocal("fake-offline", "/cache/offline", ["restart"], "query", load);
		expect(vectors).toHaveLength(1);
		expect(pipeline).toHaveBeenCalledWith("feature-extraction", "fake-offline", {
			dtype: "q8",
			local_files_only: true,
			session_options: {
				intraOpNumThreads: expect.any(Number),
				interOpNumThreads: 1,
				enableCpuMemArena: false,
			},
		});
		const passed = pipeline.mock.calls[0]?.[2] as { session_options?: { intraOpNumThreads?: number } } | undefined;
		expect(passed?.session_options?.intraOpNumThreads).toBeGreaterThanOrEqual(1);
		expect(passed?.session_options?.intraOpNumThreads).toBeLessThanOrEqual(2);
	} finally {
		vi.unstubAllEnvs();
	}
});
