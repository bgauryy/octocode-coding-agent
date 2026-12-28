import { HISTORY_BYTES, matchTexts } from "../history/search.ts";
import { formatAnchorTags, newAnchorCheckBudget } from "./anchors.ts";
import { storeUnavailable } from "./errors.ts";
import { rankNotes, type RankedNote } from "./note-search.ts";
import { parseMemoryId } from "./query.ts";
import { compileQuery, searchable } from "./safe-pattern.ts";
import {
	describeMemory,
	type Memory,
	type MemoryKind,
	type MemoryStore,
	memoryToolLine,
	noMemory,
	type ScopeFilter,
} from "./store.ts";

/** The `memory` tool's reads: `get`, `list` and `search` over one store, with one cursor. */

/** What a filtered read asks for; every given part must hold. */
interface NoteFilter {
	/** A regular expression over a note's full text. */
	query?: string;
	keywords?: string;
	/** Files, folders or URLs. */
	paths?: string[];
	scope?: ScopeFilter;
	kind?: MemoryKind;
	/** Only pinned notes. */
	pinned?: boolean;
	limit?: number;
}

interface MemoryReadParams extends NoteFilter {
	op: "search" | "list";
	cursor?: string;
}

/** Whether a note has the kind and pin the read asks for. */
const hasTraits = (note: Memory, wanted: Pick<NoteFilter, "kind" | "pinned">): boolean =>
	(wanted.kind === undefined || note.kind === wanted.kind) && (!wanted.pinned || note.pinned);

/** The notes the read's words and places find, best first; undefined when it names none, so every note is a candidate. */
async function ranking(
	store: MemoryStore,
	params: NoteFilter,
	signal?: AbortSignal,
): Promise<RankedNote[] | undefined> {
	const { keywords, paths = [], scope = "all" } = params;
	if (!keywords?.trim() && !paths.some((place) => place.trim())) return undefined;
	const notes = await rankNotes(store, { ...(keywords ? { keywords } : {}), paths, scope }, signal);
	return notes.filter(({ memory }) => hasTraits(memory, params));
}

/** Where a read stopped: the last row it consumed in list order, or with `offset` the count of ranked rows consumed. */
interface Position {
	seq: number;
	pinned?: number;
	updated?: number;
	offset?: number;
}

/** Rows fetched per step of a filtered read; one more is fetched to learn whether any remain. */
const CHUNK = 50;
/** Characters of a body on a list or search line. */
const PREVIEW_CHARS = 160;

function positionOf(cursor: string | undefined): Position | undefined {
	if (!cursor) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(cursor, "base64url").toString());
	} catch {
		parsed = undefined;
	}
	const at = parsed as Position | undefined;
	const valid =
		at &&
		typeof at === "object" &&
		!Array.isArray(at) &&
		Number.isSafeInteger(at.seq) &&
		at.seq >= 0 &&
		(at.pinned === undefined || [0, 1, 2].includes(at.pinned)) &&
		(at.updated === undefined || Number.isSafeInteger(at.updated)) &&
		(at.offset === undefined || (Number.isSafeInteger(at.offset) && at.offset >= 0));
	if (!valid) throw new Error("Invalid memory cursor; restart the search without cursor.");
	return at;
}

/** Counts memories as used; a writer that cannot serve now (queue full, closed, busy) loses only the mark, never the read. */
async function markUsedQuietly(store: MemoryStore, ids: number[]): Promise<void> {
	try {
		await store.markUsed(ids, Date.now(), true);
	} catch (error) {
		if (!storeUnavailable(error)) throw error;
	}
}

/** The whole memory `id` names (`M7`), counted as used. */
export async function getMemory(store: MemoryStore, id: string, cwd?: string): Promise<string> {
	const parsed = parseMemoryId(id);
	if (parsed === undefined) throw new Error(`"${id}" is not a memory id (M<n>).`);
	const memory = store.get(parsed);
	if (!memory) throw noMemory(parsed);
	await markUsedQuietly(store, [memory.id]);
	return describeMemory(memory, Date.now(), store.sourcesOf(memory), store.cwd ?? cwd);
}

/** Full memories matching `paths`, `keywords`, and/or `query` (ranked with file-anchored notes first), counted as used. */
export async function getMemoriesByFilter(
	store: MemoryStore,
	params: NoteFilter,
	signal?: AbortSignal,
	cwd?: string,
): Promise<{ text: string; hits: number; ids: number[]; updated: number[] }> {
	const scope = params.scope ?? "all";
	const limit = Math.min(20, Math.max(1, Math.floor(params.limit ?? 5)));
	const filter = params.query?.trim() ? compileQuery(params.query.trim()) : undefined;
	const ranked = await ranking(store, params, signal);
	const candidates: Memory[] = ranked
		? ranked.map((note) => note.memory)
		: store.list(scope, 200, {
				...(params.kind ? { kind: params.kind } : {}),
				...(params.pinned ? { pinnedOnly: true } : {}),
			});
	const sourcesMap =
		typeof store.sourcesByMemories === "function" ? store.sourcesByMemories(candidates) : new Map<number, string[]>();
	const texts = candidates.map((row) => describeMemory(row, undefined, row.sources ?? sourcesMap.get(row.id) ?? []));
	const tested = filter ? texts.map(searchable) : texts;
	const matched = filter ? await matchTexts(tested, filter, signal) : undefined;
	const top = candidates.filter((_, i) => !matched || matched.has(i)).slice(0, limit);
	const ids = top.map((memory) => memory.id);
	const updated = top.map((memory) => memory.updatedAt);
	if (ids.length > 0) await markUsedQuietly(store, ids);
	const rootCwd = store.cwd ?? cwd;
	const now = Date.now();
	const rendered = top.map((memory) =>
		describeMemory(memory, now, memory.sources ?? sourcesMap.get(memory.id) ?? [], rootCwd),
	);
	return {
		text:
			rendered.length > 0 ? `memories: ${rendered.length} loaded\n\n${rendered.join("\n\n")}` : "memories: 0 matches",
		hits: rendered.length,
		ids,
		updated,
	};
}
export async function readMemories(
	store: MemoryStore,
	params: MemoryReadParams,
	signal?: AbortSignal,
	cwd?: string,
): Promise<{ text: string; hits: number; cursor?: string }> {
	const start = positionOf(params.cursor);
	const scope = params.scope ?? "all";
	const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 10)));
	const filter = params.query?.trim() ? compileQuery(params.query.trim()) : undefined;
	const found: Memory[] = [];
	let at = start;
	let scanned = 0;
	let bytes = 0;
	let more = false;
	const ranked = await ranking(store, params, signal);
	const similar = new Set(ranked?.flatMap((note) => (note.similar ? [note.memory.id] : [])));
	for (let done = false; !done;) {
		signal?.throwIfAborted();
		const offset = at?.offset ?? 0;
		const rows: Memory[] =
			ranked?.slice(offset, offset + CHUNK + 1).map((note) => note.memory) ??
			store.scan(
				scope,
				{
					id: at?.seq ?? Number.MAX_SAFE_INTEGER,
					pinned: at?.pinned ?? 2,
					updated: at?.updated ?? Number.MAX_SAFE_INTEGER,
				},
				CHUNK + 1,
			);
		const page = rows.slice(0, CHUNK);
		const pageSources =
			typeof store.sourcesByMemories === "function" ? store.sourcesByMemories(page) : new Map<number, string[]>();
		const texts = page.map((row) => describeMemory(row, undefined, row.sources ?? pageSources.get(row.id) ?? []));
		const tested = filter ? texts.map(searchable) : texts;
		const matched = filter ? await matchTexts(tested, filter, signal) : undefined;
		done = rows.length <= CHUNK;
		for (const [i, row] of page.entries()) {
			const size = Buffer.byteLength(texts[i]);
			if (bytes + size > HISTORY_BYTES) {
				if (scanned === 0) throw new Error(`M${row.id} exceeds the search budget; get it directly by id.`);
				more = true;
				done = true;
				break;
			}
			bytes += size;
			scanned++;
			at = {
				seq: row.id,
				pinned: Number(row.pinned),
				updated: row.updatedAt,
				...(ranked ? { offset: offset + i + 1 } : {}),
			};
			if ((matched && !matched.has(i)) || !hasTraits(row, params)) continue;
			found.push(row);
			if (found.length === limit) {
				more = i < rows.length - 1;
				done = true;
				break;
			}
		}
	}
	const rootCwd = store.cwd ?? cwd;
	const hitSources =
		typeof store.sourcesByMemories === "function" ? store.sourcesByMemories(found) : new Map<number, string[]>();
	const budget = newAnchorCheckBudget();
	const lines = found.map((note) => {
		const anchors = note.sources ?? hitSources.get(note.id) ?? [];
		const tags = formatAnchorTags(anchors, rootCwd, budget);
		const marks = [tags, similar.has(note.id) ? "[similar meaning]" : ""].filter(Boolean);
		return `M${note.id}\n${[memoryToolLine(note, PREVIEW_CHARS), ...marks].join(" ")}`;
	});
	const cursor = more && at ? Buffer.from(JSON.stringify(at)).toString("base64url") : undefined;
	return {
		text: `memories: ${found.length} matches in ${scanned} scanned records\n${lines.join("\n\n")}`,
		hits: found.length,
		...(cursor ? { cursor } : {}),
	};
}
