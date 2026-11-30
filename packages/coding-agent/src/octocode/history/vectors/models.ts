import path from "node:path";
import { agentDbPath } from "../../../storage/state-paths.ts";

interface ModelTraits {
	pooling: "cls" | "mean";
	/** Prepended to a query (never a passage). */
	queryPrefix: string;
	/** Prepended to a passage (never a query). */
	passagePrefix: string;
	/**
	 * Raised when the input handling of a model already in use changes: its vectors are filed under a new space
	 * (`vectorSpace`), so the next background pass re-embeds them instead of comparing old vectors with new queries.
	 */
	revision?: number;
}

/** The retrieval instruction the arctic-embed v1 and v1.5 models and the English bge v1.5 models take on a query. */
const RETRIEVAL_QUERY = "Represent this sentence for searching relevant passages: ";

/** From each model's card. The first match wins: arctic-embed v2.0 shares its family name with v1 but not its prefix. */
const KNOWN: Array<[RegExp, ModelTraits]> = [
	[/snowflake-arctic-embed-.*v2/i, { pooling: "cls", queryPrefix: "query: ", passagePrefix: "", revision: 1 }],
	[/snowflake-arctic-embed/i, { pooling: "cls", queryPrefix: RETRIEVAL_QUERY, passagePrefix: "" }],
	[/bge-.*-en-v1\.5/i, { pooling: "cls", queryPrefix: RETRIEVAL_QUERY, passagePrefix: "" }],
	[/bge-m3/i, { pooling: "cls", queryPrefix: "", passagePrefix: "", revision: 1 }],
	[/(^|\/)(multilingual-)?e5-/i, { pooling: "mean", queryPrefix: "query: ", passagePrefix: "passage: ", revision: 1 }],
	[
		/nomic-embed-text/i,
		{ pooling: "mean", queryPrefix: "search_query: ", passagePrefix: "search_document: ", revision: 1 },
	],
];

/** Pooling and prefixes of a model; an unknown one is mean-pooled with no prefix (sentence-transformers' default). */
export function traitsOf(model: string): ModelTraits {
	return KNOWN.find(([pattern]) => pattern.test(model))?.[1] ?? { pooling: "mean", queryPrefix: "", passagePrefix: "" };
}

/** The name a model's vectors are hashed under: the model id, with its handling's revision once that has changed. */
export function vectorSpace(model: string): string {
	const { revision } = traitsOf(model);
	return revision === undefined ? model : `${model}#${revision}`;
}

export interface RecommendedModel {
	/** The `memory.embeddingModel` value: a Hugging Face repository with `onnx/model_quantized.onnx`. */
	id: string;
	/** Download size of that int8 file, in megabytes. */
	mb: number;
	languages: string;
	/** When to pick it. */
	use: string;
}

/** The models `/memory embeddings models` offers; each one's repository ships the int8 ONNX file Octocode loads. */
export const EMBEDDING_MODELS: readonly RecommendedModel[] = [
	{
		id: "Snowflake/snowflake-arctic-embed-s",
		mb: 34,
		languages: "English",
		use: "the default: the best English retrieval for its size",
	},
	{
		id: "Snowflake/snowflake-arctic-embed-xs",
		mb: 23,
		languages: "English",
		use: "the smallest and fastest, a little weaker: low-end machines",
	},
	{ id: "Xenova/bge-small-en-v1.5", mb: 34, languages: "English", use: "about as good as the default" },
	{
		id: "Xenova/multilingual-e5-small",
		mb: 118,
		languages: "94 languages",
		use: "notes and sessions in other languages, at a moderate size",
	},
	{
		id: "Snowflake/snowflake-arctic-embed-m-v2.0",
		mb: 311,
		languages: "English and many others",
		use: "the best quality in English and other languages; a large download and slower to embed",
	},
];

/** The int8 download size of `model` in megabytes, when it is one of `EMBEDDING_MODELS`. */
export const modelMb = (model: string): number | undefined => EMBEDDING_MODELS.find((each) => each.id === model)?.mb;

/** Where downloaded models are kept: one folder beside the database file, shared by every workspace. */
export const modelCacheDir = (env: NodeJS.ProcessEnv = process.env): string =>
	path.join(path.dirname(agentDbPath(env)), "models");

/** The longest text one passage embeds (about 256 tokens): longer text is cut. */
export const PASSAGE_CHARS = 1_200;
