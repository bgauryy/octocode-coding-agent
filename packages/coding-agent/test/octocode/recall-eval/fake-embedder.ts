import type { EmbedKind, Embedder } from "../../../src/octocode/history/vectors/embedder.ts";

/**
 * A deterministic stand-in for an embedding model: words of one concept (a small general-purpose synonym lexicon)
 * share a dimension, so a paraphrase lands near its source while unrelated text stays orthogonal; other words fall
 * into hashed dimensions at a low weight. No model is loaded and nothing is downloaded.
 */
const CONCEPTS: string[][] = [
	[
		"login",
		"sign",
		"signing",
		"signin",
		"oauth",
		"auth",
		"authentication",
		"redirect",
		"session",
		"cookie",
		"callback",
		"token",
		"tokens",
		"refresh",
		"refreshed",
	],
	["startup", "start", "cold", "boot", "launch", "lazy", "slow", "first", "profiling", "ms"],
	["color", "colors", "palette", "theme", "flash", "flicker", "paint", "hydration", "hex", "dark"],
	["package", "packages", "manager", "dependency", "dependencies", "yarn", "npm", "lockfile", "install"],
	["ship", "release", "publish", "version", "tag", "changelog"],
	["reconnect", "network", "drop", "dropped", "backoff", "blip", "offline", "heartbeat"],
	["database", "locked", "lock", "sqlite", "busy", "timeout", "migration", "writer", "sqlite_busy"],
	["unreliable", "flaky", "stabilize", "retry", "nightly", "green", "regressions"],
	["microsoft", "windows"],
	["test", "tests", "e2e", "end-to-end"],
	["coding", "style", "whitespace", "indentation", "tabs", "spaces", "formatted", "oxfmt", "reformat"],
];
const CONCEPT_OF = new Map(CONCEPTS.flatMap((words, at) => words.map((word): [string, number] => [word, at])));
const DIM = 256;

const hash = (text: string): number => {
	let h = 2166136261;
	for (const char of text) h = Math.imul(h ^ char.charCodeAt(0), 16777619);
	return h >>> 0;
};

/** The unit vector of `text`. */
export function fakeVector(text: string): Float32Array {
	const vector = new Float32Array(DIM);
	for (const word of text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []) {
		const concept = CONCEPT_OF.get(word);
		// A concept's words share one dimension; every word also keeps its own (hashed), so an exact word counts more.
		if (concept !== undefined) vector[concept] += 1;
		vector[CONCEPTS.length + (hash(word) % (DIM - CONCEPTS.length))] += concept === undefined ? 0.15 : 0.6;
	}
	const norm = Math.hypot(...vector) || 1;
	return vector.map((value) => value / norm);
}

export const fakeEmbedder = (
	model = "fake-concepts",
): Embedder & { calls: Array<{ kind: EmbedKind; count: number }> } => {
	const calls: Array<{ kind: EmbedKind; count: number }> = [];
	return {
		model,
		calls,
		async embed(texts, kind) {
			calls.push({ kind, count: texts.length });
			return texts.map(fakeVector);
		},
	};
};
