import { createHash } from "node:crypto";
import type { Candidate, Store } from "../fuse.ts";
import { PASSAGE_CHARS, vectorSpace } from "./models.ts";

/** One record semantic recall embeds, and what a hit on it shows (the same `Candidate` a word search of its store gives). */
export interface VectorDoc {
	store: Store;
	/** The key the store's word hits use, so a record found both ways fuses into one hit. */
	key: string;
	/** The text embedded (cut to `PASSAGE_CHARS`). */
	text: string;
	/** A memory's scope. */
	scope?: string;
	/** The session of a transcript entry or archive passage. */
	session?: string;
	/** When it was written (ms): newer records embed first. */
	time: number;
	candidate: Candidate;
}

/** Every record of a store now, and whether the list is all of them (an incomplete list never prunes stored vectors). */
export interface Collected {
	docs: VectorDoc[];
	complete: boolean;
}

/** Records one embedding pass reads from one store at most. */
export const MAX_DOCS = 20_000;

export const embedText = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, PASSAGE_CHARS);

/** A record's hash in `model`'s vector space: a change of text, model or input handling (`vectorSpace`) re-embeds it. */
export const hashOf = (model: string, text: string): string =>
	createHash("sha1").update(vectorSpace(model)).update("\0").update(text).digest("hex").slice(0, 20);

/** The newest `MAX_DOCS` of `docs`, with whether none were left out. */
export function newest(docs: VectorDoc[]): Collected {
	docs.sort((a, b) => b.time - a.time || (a.key < b.key ? -1 : 1));
	return { docs: docs.slice(0, MAX_DOCS), complete: docs.length <= MAX_DOCS };
}

/** A store other than the history's that the embedding pass reads (a memory or backlog lister of the caller's workspace). */
export interface DocSource {
	store: Store;
	collect(cwd: string): Collected;
}

let registered: readonly DocSource[] = [];

/** Registers the stores beyond the history's that every embedding pass reads (the archive tool does, once). */
export function registerDocSources(sources: readonly DocSource[]): void {
	registered = sources;
}

/** The registered stores. */
export const docSources = (): readonly DocSource[] => registered;
