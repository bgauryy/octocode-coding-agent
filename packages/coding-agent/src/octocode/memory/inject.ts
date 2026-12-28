import { renderPrompt } from "../../core/prompt-template.ts";
import { USER_AUTHOR } from "../../../../db/src/api.ts";
import { harnessSource, sourcedText } from "../events/source.ts";
import { contentText } from "../shared/util.ts";
import { type AnchorCheckBudget, extractQueryPathTokens, formatAnchorTags, newAnchorCheckBudget } from "./anchors.ts";
import { isCandidate } from "./file/candidate-tags.ts";
import { NOTE_CHARS, totalBudget } from "./limits.ts";
import { linkedNotes } from "./note-search.ts";
import { quotedLine } from "./quoted-line.ts";
import {
	clearsFloor,
	contentWords,
	MAX_QUERY_TERMS,
	memoryLabel,
	MIN_CONTENT_TERMS,
	stem,
	rareStems,
	terms,
} from "./query.ts";
import { type Memory, type MemoryStore, memoryGetCall, memoryTags, type ScopeFilter } from "./store.ts";
import { isUrl } from "./urls.ts";
import { asRecord, isRecord } from "@octocodeai/octocode-contracts/guards";
import { BranchIndex, type BranchSource } from "../shared/branch-index.ts";

export const MEMORY_MESSAGE_TYPE = "octocode-memory";
/** The `memory` tool's name, whose save/get results count as shown memories (`savedResult`). */
export const MEMORY_TOOL_NAME = "memory";
/** Tool-result `details` key carrying the memories added to a backlog claim's reply. */
export const RECALLED_TOOL_DETAILS = "recalledMemories";
export const MEMORY_HEADER = renderPrompt("notices/memory-header.md", { again: false });
/** The message text an injection is sent as: under the memory source's header. */
export const memoryMessageText = (content: string): string => sourcedText(content, harnessSource("memory"));

/** Whether an injection's message text opens with the whole caveat (after its source header). */
const opensWhole = (text: string): boolean =>
	text.startsWith(MEMORY_HEADER) || text.startsWith(memoryMessageText(MEMORY_HEADER));

/** The header of a later injection, while one with the whole caveat is still in context (`headerInContext`). */
export const MEMORY_HEADER_AGAIN = renderPrompt("notices/memory-header.md", { again: true });

/** Characters of the whole injected message (header included), for a window of the floor size; `selectInjection` grows it with its `contextWindow`. */
export const TOTAL_BUDGET = totalBudget();
/** Notes taken because of a file, folder or URL the subject names, so a broad folder leaves room for the notes its words find. */
const PLACED_K = 3;
/** Notes read per kind of place before the seen and hidden ones are skipped. */
const PLACED_WINDOW = 50;
/** Hits fetched per wanted one: the relevance filter drops some, so irrelevant top hits must not crowd out relevant lower ones. */
const SEARCH_WINDOW = 3;
/** A hit scoring below this share of the best hit is noise. */
const RELATIVE_THRESHOLD = 0.3;
/** Shorter prompt words (`ts`, `ok`) match too much by chance to pull a memory in. */
const MIN_TERM_LENGTH = 3;
export interface Injection {
	content: string;
	ids: number[];
	/** Each injected memory's `updatedAt`, in `ids` order: an edit after this makes it new again. */
	updated: number[];
	/** Each injected memory's title, in `ids` order, for the recall notice. */
	titles: string[];
	/** Each injected memory's scope, in `ids` order, for the recall notice. */
	scopes: string[];
	/** The session notes the message carries (`lead`). */
	sessionNotes?: Array<{ id: number; version: number }>;
}

/**
 * Ids injected earlier on this branch, each with the `updatedAt` of the version injected (undefined for an injection
 * that did not record it), from the `octocode-memory` custom messages in `entries`, oldest first, and from the results
 * of `memory` tool saves, which show the saved version to the model already. A compaction
 * summarizes the messages before its first kept entry away, so only injections from that entry on count (all of them
 * are dropped when the kept entry is unknown). An omitted or changed injection no longer suppresses recall.
 */
export function injectedIds(entries: readonly unknown[]): Map<number, number | undefined> {
	return new Map(keptInjections(entries).flatMap((injection) => (injection.intact ? injection.ids : [])));
}

/**
 * Whether an injection that opens with the whole caveat (`MEMORY_HEADER`) is still in context on this branch, by the
 * same rule as `injectedIds`: a later injection then opens with `MEMORY_HEADER_AGAIN`. After a compaction that kept
 * none, or kept only later ones, the next injection states the caveat whole again.
 */
export function headerInContext(entries: readonly unknown[]): boolean {
	return keptInjections(entries).some((injection) => injection.whole);
}

type KeptInjection = {
	recallKey?: string;
	at: number;
	id: string | undefined;
	content: string;
	ids: Array<[number, number | undefined]>;
	intact: boolean;
	whole: boolean;
};

/** A fold of a branch into the injections a compaction has not summarized away (`keptInjections`). */
interface InjectionFold {
	/** How many entries the fold has read: the next entry's position. */
	read: number;
	/** Each entry's position by id, so a compaction can find its first kept entry. */
	readonly position: Map<string, number>;
	injections: KeptInjection[];
}

const startFold = (): InjectionFold => ({ read: 0, position: new Map(), injections: [] });

function foldInjection(fold: InjectionFold, entry: unknown): void {
	const at = fold.read++;
	if (!isRecord(entry)) return;
	if (typeof entry.id === "string") fold.position.set(entry.id, at);
	if (entry.type === "compaction") {
		const kept = typeof entry.firstKeptEntryId === "string" ? fold.position.get(entry.firstKeptEntryId) : undefined;
		fold.injections = kept === undefined ? [] : fold.injections.filter((injection) => injection.at >= kept);
		return;
	}
	if (entry.type === "context_edit") {
		if (typeof entry.targetId !== "string") return;
		const injection = fold.injections.find((injection) => injection.id === entry.targetId);
		if (injection) {
			const replacement = asRecord(entry.replacement).content;
			const text = contentText(replacement);
			injection.intact = entry.replacement !== null && text === injection.content;
			injection.whole = opensWhole(text);
		}
		return;
	}
	const saved = savedResult(entry);
	if (!saved && (entry.type !== "custom_message" || entry.customType !== MEMORY_MESSAGE_TYPE)) return;
	const details = asRecord(saved ? saved.details : entry.details);
	const list = Array.isArray(details.ids) ? details.ids : [];
	const updated = Array.isArray(details.updated) ? details.updated : [];
	const content = contentText(saved ? saved.content : entry.content);
	fold.injections.push({
		at,
		id: typeof entry.id === "string" ? entry.id : undefined,
		content,
		intact: true,
		...(typeof details.recallKey === "string" ? { recallKey: details.recallKey } : {}),
		whole: !saved && opensWhole(content),
		ids: list.flatMap((id, index): Array<[number, number | undefined]> =>
			typeof id === "number" ? [[id, typeof updated[index] === "number" ? updated[index] : undefined]] : [],
		),
	});
}

/**
 * The message of a successful `memory` tool save in `entry`: its details name the saved version (`updated`), which the
 * result shows. Reads and deletes record no version, so they never count a memory as seen.
 */
function savedResult(entry: Record<string, unknown>): Record<string, unknown> | undefined {
	if (entry.type !== "message") return undefined;
	const message = asRecord(entry.message);
	if (message.role !== "toolResult" || message.isError === true) return undefined;
	const details = asRecord(message.details);
	if (message.toolName === MEMORY_TOOL_NAME && Array.isArray(details.updated)) return message;
	const recalled = asRecord(details[RECALLED_TOOL_DETAILS]);
	if (Array.isArray(recalled.ids) && Array.isArray(recalled.updated)) {
		return { ...message, details: recalled };
	}
	return undefined;
}

/** The injections a compaction has not summarized away, oldest first. */
function keptInjections(entries: readonly unknown[]): KeptInjection[] {
	const fold = startFold();
	for (const entry of entries) foldInjection(fold, entry);
	return fold.injections;
}

const injectionIndex = new BranchIndex<InjectionFold>(startFold, foldInjection);

/**
 * `injectedIds` and `headerInContext` of the session's current branch, read once per prompt: the branch is folded only
 * from where the last prompt's read ended (`BranchIndex`), and again from its start on another branch.
 */
export function sessionInjections(session: BranchSource): {
	injected: Map<number, number | undefined>;
	headerInContext: boolean;
	recallKey?: string;
} {
	const kept = injectionIndex.read(session).injections;
	const recallKey = kept.findLast((entry) => entry.intact && entry.recallKey !== undefined)?.recallKey;
	return {
		...(recallKey ? { recallKey } : {}),
		injected: new Map(kept.flatMap((injection) => (injection.intact ? injection.ids : []))),
		headerInContext: kept.some((injection) => injection.whole),
	};
}

/** Of the `injected` ids, those whose memory is unchanged since: a memory edited after its injection is sent again. */
export function unchangedIds(
	store: Pick<MemoryStore, "updatedAt">,
	injected: ReadonlyMap<number, number | undefined>,
): Set<number> {
	const current = store.updatedAt([...injected.keys()]);
	return new Set([...injected].flatMap(([id, at]) => (at === undefined || current.get(id) === at ? [id] : [])));
}

/** The latest notes added to the model's context in `entries`, by a claim's reply or an `octocode-memory` message, for `/memory last`. */
export function lastInjection(entries: readonly unknown[]): { content: string; ids: number[] } | undefined {
	for (const entry of entries.toReversed()) {
		if (!isRecord(entry)) continue;
		if (entry.type === "custom_message" && entry.customType === MEMORY_MESSAGE_TYPE)
			return { content: contentText(entry.content), ids: noteIds(entry.details) };
		const message = asRecord(entry.message);
		const recalled = asRecord(message.details)[RECALLED_TOOL_DETAILS];
		if (entry.type !== "message" || !isRecord(recalled)) continue;
		const text = contentText(message.content);
		const start = text.lastIndexOf(memoryMessageText("").trimEnd());
		return { content: start < 0 ? text : text.slice(start), ids: noteIds(recalled) };
	}
	return undefined;
}

function noteIds(details: unknown): number[] {
	const { ids } = asRecord(details);
	return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number") : [];
}

/**
 * The notes to add when work on a subject starts: up to `PLACED_K` for the `places` it names, then `topK` BM25 hits
 * shared by `query` and the `also` texts, each searched alone. A hit clears the absolute floor (`clearsFloor`) for its
 * text's words of 3+ letters and scores at least `RELATIVE_THRESHOLD` of that text's best hit. `seen` ids are skipped
 * and the whole message (header too) stays within `totalBudget`. Undefined when nothing new qualifies. The first line is
 * the caveat, whole unless `headerInContext` says an earlier injection still shows it.
 *
 * Meaning is not used here: the nearest note to any text scores about as high as a fitting one, so unasked recall needs
 * a shared word, file or URL. `memory search` (`note-search.ts`) adds meaning, where the agent judges the hits.
 */
export function selectInjection(
	store: MemoryStore,
	options: {
		query: string;
		/** More texts about the same subject (an item's goal beside its title). */
		also?: readonly string[];
		/** Files, folders and URLs the subject names. */
		places?: readonly string[];
		scope: ScopeFilter;
		seen: ReadonlySet<number>;
		topK: number;
		/** The whole caveat is already in context (`headerInContext`): open with the short header. */
		headerInContext?: boolean;
		/** Session notes the model cannot see (`session-notes-inject.ts`): their lines come first, outside `TOTAL_BUDGET`, and the message is sent even when no memory qualifies. */
		lead?: { lines: string[]; notes: Array<{ id: number; version: number }> };
		now?: number;
		/** The model's context window in tokens: the budget grows with it (`limits.ts`); the line cut does not. */
		contextWindow?: number;
		/** Workspace root for verifying file anchors on injected memories. */
		cwd?: string;
	},
): Injection | undefined {
	const now = options.now ?? Date.now();
	const rootCwd = store.cwd ?? options.cwd;
	const anchorBudget = newAnchorCheckBudget();
	const lines: string[] = [];
	const ids: number[] = [];
	const updated: number[] = [];
	const titles: string[] = [];
	const scopes: string[] = [];
	const totalMax = totalBudget(options.contextWindow);
	const lineMax = NOTE_CHARS;
	const header = options.headerInContext === true ? MEMORY_HEADER_AGAIN : MEMORY_HEADER;
	// The whole message counts toward `TOTAL_BUDGET`: the header, and each line with its newline.
	let used = header.length;
	/** A queued lesson candidate is checkpoint detail waiting for a pass, not a saved note (`file/candidate-tags.ts`). */
	const take = (memory: Memory): boolean => {
		if (options.seen.has(memory.id) || ids.includes(memory.id) || isCandidate(memory)) return false;
		const anchors = memory.sources ?? store.sourcesOf(memory);
		const line = injectedLine(memory, now, lineMax, anchors, rootCwd, anchorBudget);
		if (used + line.length + 1 > totalMax) return false;
		lines.push(line);
		ids.push(memory.id);
		updated.push(memory.updatedAt);
		titles.push(memory.title);
		scopes.push(memory.scope);
		used += line.length + 1;
		return true;
	};
	/** Takes at most `limit` of `notes`, in order. */
	const takeUpTo = (notes: Iterable<Memory>, limit: number): void => {
		let added = 0;
		for (const memory of notes) {
			if (added >= limit) return;
			if (take(memory)) added++;
		}
	};
	takeUpTo(placedNotes(store, options.places ?? [], options.scope, options.seen, now), PLACED_K);
	const texts = [options.query, ...(options.also ?? [])].filter((text) => text.trim() !== "");
	const share = Math.ceil(options.topK / Math.max(1, texts.length));
	for (const text of texts)
		takeUpTo(matchingNotes(store, text, share, { ...options, isTitle: text === options.query }, now), share);
	const lead = options.lead ?? { lines: [], notes: [] };
	if (ids.length === 0 && lead.lines.length === 0) return undefined;
	return {
		content: [header, ...lead.lines, ...lines].join("\n"),
		ids,
		updated,
		titles,
		scopes,
		...(options.lead ? { sessionNotes: lead.notes } : {}),
	};
}

/** The unseen notes about the files, folders and URLs in `places`: linked URLs first, then files, then files below a folder. */
function placedNotes(
	store: MemoryStore,
	places: readonly string[],
	scope: ScopeFilter,
	seen: ReadonlySet<number>,
	now: number,
): Memory[] {
	if (places.length === 0) return [];
	const files = places.filter((place) => !isUrl(place));
	const named = files.length > 0 ? store.search("", scope, PLACED_WINDOW, seen, now, files.join(" ")) : [];
	return [
		...linkedNotes(store, places.filter(isUrl), scope, PLACED_WINDOW),
		...named.filter((hit) => hit.anchorMatched),
		...store.belowFolders(files, scope, PLACED_WINDOW),
	].filter((note) => !seen.has(note.id));
}

/** The unseen notes that match `text` by its content words or by a file it names, best first, without the noise far below the best. */
function matchingNotes(
	store: MemoryStore,
	text: string,
	wanted: number,
	options: { scope: ScopeFilter; seen: ReadonlySet<number>; isTitle: boolean },
	now: number,
): Memory[] {
	const { scope, seen, isTitle } = options;
	const words = terms(text, MAX_QUERY_TERMS, MIN_TERM_LENGTH);
	// Only a title's: a goal names many things in passing.
	let rare = new Set<string>();
	let content = words;
	if (words.length > 0 && typeof store.documentFrequencies === "function") {
		const frequency = store.documentFrequencies(words, scope);
		content = contentWords(words, frequency, store.count(scope));
		if (isTitle) rare = rareStems(content, frequency);
	}
	const specific = content.length >= MIN_CONTENT_TERMS;
	// An explicit path identifies a subject even when every word in it is short or common.
	if (!specific && extractQueryPathTokens(text).length === 0) return [];
	const stems = new Set(content.map(stem));
	const hits = store
		.search(specific ? content.join(" ") : "", scope, wanted * SEARCH_WINDOW, seen, now, text)
		.filter((hit) => hit.anchorMatched || (specific && clearsFloor(hit, stems, rare)));
	const best = hits[0]?.score ?? 0;
	return hits.filter((hit) => hit.score >= best * RELATIVE_THRESHOLD);
}

/**
 * One memory on one line within `lineMax`: its label, tags with its age, `(agent-written)` unless the user wrote it, then
 * the title and the body, each as one JSON string. The quotes and escapes keep either from ending its line, imitating
 * another entry or reading as a directive. A body that does not fit is cut and ends with the call that reads it whole.
 */
function injectedLine(
	memory: Memory,
	now: number,
	lineMax: number,
	anchors: readonly string[] = [],
	cwd?: string,
	budget?: AnchorCheckBudget,
): string {
	const prefix = `${memoryLabel(memory.id)} (${memoryTags(memory, now)})${memory.author === USER_AUTHOR ? "" : " (agent-written)"} `;
	const tags = formatAnchorTags(anchors, cwd, budget);
	const suffix = tags ? ` ${tags}` : "";
	return quotedLine(prefix, memory.title, memory.body, memoryGetCall(memory.id), lineMax, suffix);
}
