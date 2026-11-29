import path from "node:path";
import { agentDbPath } from "../../../storage/state-paths.ts";

interface ModelTraits {
	pooling: "cls" | "mean";
	/** Prepended to a query (never a passage). */
	queryPrefix: string;
}

const KNOWN: Array<[RegExp, ModelTraits]> = [
	[
		/snowflake-arctic-embed/i,
		{ pooling: "cls", queryPrefix: "Represent this sentence for searching relevant passages: " },
	],
	[/bge-.*-en-v1\.5/i, { pooling: "cls", queryPrefix: "Represent this sentence for searching relevant passages: " }],
];

/** Pooling and query prefix of a model; an unknown one is mean-pooled with no prefix. */
export function traitsOf(model: string): ModelTraits {
	return KNOWN.find(([pattern]) => pattern.test(model))?.[1] ?? { pooling: "mean", queryPrefix: "" };
}

/** Where downloaded models are kept: one folder beside the database file, shared by every workspace. */
export const modelCacheDir = (env: NodeJS.ProcessEnv = process.env): string =>
	path.join(path.dirname(agentDbPath(env)), "models");

/** The longest text one passage embeds (about 256 tokens): longer text is cut. */
export const PASSAGE_CHARS = 1_200;
