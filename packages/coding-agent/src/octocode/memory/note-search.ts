import path from "node:path";
import { canonicalizePath, isWithin } from "@octocodeai/octocode-common/paths";
import { RRF_K } from "../history/fuse.ts";
import { vectorHits } from "../history/vectors/search.ts";
import { isCandidate, isRetired } from "./file/candidate-tags.ts";
import { parseMemoryId } from "./query.ts";
import type { Memory, MemoryStore, ScopeFilter } from "./store.ts";
import { isUrl, linksTo, urlKey, urlsIn } from "./urls.ts";

/** The ranked note search behind `memory search`, `memory get` by filter and `/memory search`. */

export interface NoteQuery {
	/** Topic words; a URL among them is searched as a URL. */
	keywords?: string;
	/** Files, folders or URLs. */
	paths?: readonly string[];
	scope: ScopeFilter;
}

export interface RankedNote {
	memory: Memory;
	/** Found by meaning alone: it shares no word, file or URL with the query. */
	similar?: true;
}

/** The most notes one search ranks; its pages are cut from this list. */
const RANK_WINDOW = 1000;
/** Notes added by meaning alone: near in meaning is weak evidence, so they never bury the notes that match. */
const SIMILAR_ONLY = 5;
/** How a note was located, best first; a note found by words or meaning has no place. */
const PLACE = { file: 3, url: 2, folder: 1, none: 0 } as const;

/** `place` as notes anchor it: relative to the workspace, however it is reached, with `/`. A place outside it stays as written. */
function workspacePath(place: string, cwd: string | undefined): string {
	const posix = place.replaceAll("\\", "/");
	if (!cwd) return posix;
	const named = path.resolve(cwd, posix);
	const inside = [named, canonicalizePath(named)].find((file) => isWithin(file, cwd));
	return (inside && path.relative(cwd, inside).split(path.sep).join("/")) || posix;
}

/** Notes whose text links to one of `urls`, to a page below it, or to its parent page; newest first. */
export function linkedNotes(store: MemoryStore, urls: readonly string[], scope: ScopeFilter, limit: number): Memory[] {
	const keys = [...new Set(urls.map(urlKey))].filter(Boolean);
	if (keys.length === 0) return [];
	const hosts = [...new Set(keys.map((key) => key.split("/", 1)[0]))];
	return store
		.mentioning(hosts, scope, limit)
		.filter((note) => linksTo(`${note.title}\n${note.keywords}\n${note.body}`, keys));
}

/** The text a note is embedded by, and matched by when its vector is found. */
export const embeddedText = (note: Pick<Memory, "title" | "body">): string => `${note.title} ${note.body}`;

/**
 * Note `id` as it is now, unless it is gone, retired, a queued candidate, or no longer says `text`: a vector can outlive
 * its note's text until the next background pass.
 */
export function liveNote(store: MemoryStore, id: number, text: string): Memory | undefined {
	const note = store.get(id);
	return note && !isCandidate(note) && !isRetired(note) && embeddedText(note) === text ? note : undefined;
}

/** Notes near `text` in meaning, best first; empty while semantic recall is off or not ready (`vectorHits`). */
async function similarNotes(store: MemoryStore, text: string, signal?: AbortSignal): Promise<Memory[]> {
	if (!text || !store.workspaceId) return [];
	const found = await vectorHits(store.workspaceId, text, { stores: ["memory"], ...(signal ? { signal } : {}) });
	return found.flatMap((candidate) => {
		const id = parseMemoryId(candidate.id);
		return (id !== undefined && liveNote(store, id, candidate.text)) || [];
	});
}

/**
 * The notes of `query.scope` that match, best first: notes about a named file, then notes that link to a named URL, then
 * notes about a file below a named folder, then the rest by words and meaning together (reciprocal rank). Bounded by
 * `RANK_WINDOW`.
 */
export async function rankNotes(store: MemoryStore, query: NoteQuery, signal?: AbortSignal): Promise<RankedNote[]> {
	const typed = query.keywords?.trim() ?? "";
	const places = (query.paths ?? []).map((place) => place.trim()).filter(Boolean);
	const inWords = urlsIn(typed);
	const words = inWords.reduce((text, url) => text.replace(url, " "), typed).trim();
	const files = places.filter((place) => !isUrl(place)).map((place) => workspacePath(place, store.cwd));
	const text = [words, ...files].filter(Boolean).join(" ");
	const anchors = files.join(" ");
	const { scope } = query;

	const found = new Map<number, { memory: Memory; place: number; score: number; similar?: true }>();
	const add = (memory: Memory, place: number, score: number) => {
		const held = found.get(memory.id);
		if (held) Object.assign(held, { place: Math.max(held.place, place), score: held.score + score });
		else found.set(memory.id, { memory, place, score });
	};
	const now = Date.now();
	store
		.search(text, scope, RANK_WINDOW, new Set(), now, anchors || undefined)
		.forEach((hit, rank) => add(hit, hit.anchorMatched ? PLACE.file : PLACE.none, 1 / (RRF_K + rank + 1)));
	for (const note of linkedNotes(store, [...places.filter(isUrl), ...inWords], scope, RANK_WINDOW))
		add(note, PLACE.url, 0);
	for (const note of store.belowFolders(files, scope, RANK_WINDOW)) add(note, PLACE.folder, 0);

	let alone = 0;
	for (const [rank, memory] of (await similarNotes(store, words, signal)).entries()) {
		const score = 1 / (RRF_K + rank + 1);
		const held = found.get(memory.id);
		if (held) held.score += score;
		else if (alone < SIMILAR_ONLY && (scope === "all" || memory.scope === scope)) {
			found.set(memory.id, { memory, place: PLACE.none, score, similar: true });
			alone++;
		}
	}
	return [...found.values()]
		.sort((a, b) => b.place - a.place || b.score - a.score || b.memory.id - a.memory.id)
		.map(({ memory, similar }) => ({ memory, ...(similar ? { similar } : {}) }));
}
