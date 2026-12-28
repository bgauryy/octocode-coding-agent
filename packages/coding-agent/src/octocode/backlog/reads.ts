import {
	type PathMatch,
	comparePathMatch,
	matchPaths,
	normalizeRepoPath,
} from "@octocodeai/octocode-contracts/backlogs";
import {
	LIST_STATES,
	type State,
	type Note,
	type NoteKind,
	type BacklogComment,
	type BacklogAudit,
} from "@octocodeai/octocode-contracts/snapshot";
import { escapeRegExp } from "@octocodeai/octocode-common/regexp";
import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import { redactValue } from "../../core/session-manager/codec.ts";
import { type Db, backlog, itemHandoffs, recordAnchors, sessions } from "../../../../db/src/api.ts";
import { anchorMatchesQueryPaths, extractQueryPathTokens } from "../shared/anchors.ts";
import { sessionRowsOf } from "../../storage/workspace-database.ts";
import { liveProcess } from "../shared/process.ts";
import { runningPid, sessionRunningPid } from "../shared/session-liveness.ts";
import { type Row, toItem } from "./row.ts";
import { enrichItems } from "./entities.ts";
import { type BacklogCounts, summarizeCounts } from "./counts.ts";
import { type Item, BacklogError, noItemText, parseRef } from "./item.ts";
import type { ListQuery } from "./inputs.ts";

type TextSnippet = backlog.TextSnippet;

/** One item by ref or number, with its entities; undefined when no item has that number. */
export function getItem(db: Db, repo: string, ref: string | number): Item | undefined {
	const seq = typeof ref === "number" ? ref : parseRef(ref);
	if (seq === undefined) return undefined;
	const row = backlog.itemBySeq(db, repo, seq) as Row<State> | undefined;
	return row ? enrichItems(db, repo, [toItem(row)])[0] : undefined;
}

/** The items that came from `item`, in board order. */
export function derived(db: Db, repo: string, item: Item): Item[] {
	const rows = backlog.derivedFrom(db, item.rowId) as Row<State>[];
	return enrichItems(db, repo, rows.map(toItem));
}

/** The row id of the item `ref` names, refused when it is missing, is `item` itself, or already comes from `item`. */
export function origin(db: Db, repo: string, ref: string, item?: Item): number {
	const target = getItem(db, repo, ref);
	if (!target) throw new BacklogError(`No backlog item ${visibleControls(ref)} to link from.`);
	if (!item) return target.rowId;
	if (target.rowId === item.rowId) throw new BacklogError(`${item.ref} cannot come from itself.`);
	const seen = new Set<number>();
	for (
		let at: Item | undefined = target;
		at?.from !== undefined && !seen.has(at.seq);
		at = getItem(db, repo, at.from)
	) {
		seen.add(at.seq);
		if (at.from === item.seq)
			throw new BacklogError(`${target.ref} already comes from ${item.ref}: the link would make a loop.`);
	}
	return target.rowId;
}

/** The number an item id names (`B12`, `b12`, `12`), refused when it names none. */
function seqOf(ref: string): number {
	const seq = parseRef(ref);
	if (seq === undefined) throw new BacklogError(`${visibleControls(ref)} is not an item id, e.g. "B12".`);
	return seq;
}

/** The SQL filter of a listing: item ids become numbers or row ids, and a missing parent or origin is refused. */
function filterOf(db: Db, repo: string, query: ListQuery): backlog.ItemFilter {
	const text = query.query?.trim();
	const words = query.title?.trim().split(/\s+/).filter(Boolean) ?? [];
	const parent = query.parentId === undefined ? undefined : getItem(db, repo, query.parentId);
	if (query.parentId !== undefined && !parent)
		throw new BacklogError(`No backlog item ${visibleControls(query.parentId)}.`);
	const tags = query.tags?.map((tag) => tag.trim().replace(/^#+/, "")).filter(Boolean);
	return {
		repo,
		states: query.states?.length ? [...new Set(query.states)] : [...LIST_STATES],
		...(text ? { text } : {}),
		...(query.from !== undefined ? { fromItem: origin(db, repo, query.from) } : {}),
		...(query.ids ? { seqs: query.ids.map(seqOf) } : {}),
		...(words.length ? { titleWords: words } : {}),
		...(parent ? { underItem: parent.rowId } : {}),
		...(query.types ? { types: query.types } : {}),
		...(query.maxPriority !== undefined ? { maxPriority: query.maxPriority } : {}),
		...(tags?.length ? { tags } : {}),
		...(query.dependsOn ? { dependsOn: query.dependsOn.map((ref) => `B${seqOf(ref)}`) } : {}),
		...(query.blocked !== undefined ? { blocked: query.blocked } : {}),
		...(query.assignees ? { assignees: query.assignees } : {}),
		...(query.updatedSince !== undefined ? { updatedSince: query.updatedSince } : {}),
		...(query.createdSince !== undefined ? { createdSince: query.createdSince } : {}),
	};
}

/** The path filter of a query: its entries normalized, none when the filter is absent or names only the repository root. */
const pathQueries = (query: ListQuery): string[] => (query.paths ?? []).map(normalizeRepoPath).filter(Boolean);

/** One page of a listing: `pathMatches` says why each item touches the path filter, `snippets` where each matched the text. */
export interface ListResult {
	items: Item[];
	total: number;
	pathMatches?: Map<string, PathMatch>;
	snippets?: Map<string, TextSnippet>;
}

/** The item as path search reads it: the files its completions name count as `output` links. */
function withCompletionFiles(item: Item): Item {
	const files = item.completions.flatMap((completion) => completion.files);
	if (!files.length) return item;
	const links = files.map((file) => ({
		relation: "output" as const,
		target: { resource: "files" as const, repositoryKey: file.repositoryKey ?? "", path: file.path },
	}));
	return { ...item, links: [...(item.links ?? []), ...links] };
}

/** Whether `text` names the repository path `query` on whole segments: `src/a` is not in `src/a.ts`, `src/ab` or `lib/src/a`. */
function namesPath(text: string, query: string): boolean {
	const escaped = escapeRegExp(query);
	// A path with folders starts at the repository root; a bare file or folder name may sit under any folder.
	const before = query.includes("/") ? String.raw`(?<![\w./-])` : String.raw`(?<![\w.-])`;
	return new RegExp(`${before}${escaped}${String.raw`(?![\w-]|\.\w)`}`).test(text.replace(/\\/g, "/"));
}

/**
 * A mention of a path in what the item's history says (notes, comments, completion summaries, evidence): the index
 * finds candidates by the path's tokens, and the text confirms the path on whole segments.
 */
function historyMatch(
	db: Db,
	item: Item,
	paths: readonly string[],
	history: ReadonlyArray<Set<number>>,
): PathMatch | undefined {
	const wanted = paths.filter((_, at) => history[at].has(item.rowId));
	if (!wanted.length) return undefined;
	const said = [
		...item.evidence,
		...item.completions.flatMap((entry) => [entry.summary, entry.lesson ?? "", entry.verification.summary]),
		...backlog.notesPage(db, item.rowId, -1, 0).map((note) => note.text),
		...backlog.commentsOf(db, item.rowId).map((comment) => comment.text),
	].join("\n");
	const found = wanted.find((entry) => namesPath(said, entry));
	return found === undefined ? undefined : { kind: "mention", depth: 0, reason: `history mentions ${found}` };
}

/** Where each of `items` matched `text`, by ref; nothing without a text or an index. */
function snippetsOf(db: Db, items: readonly Item[], text: string | undefined): { snippets?: Map<string, TextSnippet> } {
	if (!text || !items.length) return {};
	const found = backlog.textSnippets(
		db,
		items.map((item) => item.rowId),
		text,
	);
	const byRef = new Map(
		items.flatMap((item) => (found.has(item.rowId) ? [[item.ref, found.get(item.rowId)!] as const] : [])),
	);
	return byRef.size ? { snippets: byRef } : {};
}

/**
 * Items matching `query` (every state when `states` is unset) in its sort order, board order by default; `total` counts
 * past the limit. With `paths`, items are ranked by how they touch a path (`matchPaths`) before that order, and
 * `pathMatches` says why each matched.
 */
export function list(db: Db, repo: string, query: ListQuery = {}): ListResult {
	const filter = filterOf(db, repo, query);
	const paths = pathQueries(query);
	// A text search ranks by relevance unless a sort is asked for.
	const sort = query.sort ?? (filter.text ? "relevance" : undefined);
	if (paths.length) {
		// Matching reads paths, evidence, links and completion files, so it runs on the enriched items that pass the other filters.
		const rows = backlog.listItems(db, filter, -1, 0, sort) as Row<State>[];
		const pathMatches = new Map<string, PathMatch>();
		const history = paths.map((entry) => backlog.textMatchIds(db, repo, entry));
		const matched = enrichItems(db, repo, rows.map(toItem)).filter((item) => {
			const match = matchPaths(withCompletionFiles(item), paths) ?? historyMatch(db, item, paths, history);
			if (match) pathMatches.set(item.ref, match);
			return match !== undefined;
		});
		// Array.sort is stable: equal matches keep the requested order.
		matched.sort((a, b) => comparePathMatch(pathMatches.get(a.ref)!, pathMatches.get(b.ref)!));
		const start = query.offset ?? 0;
		const items = matched.slice(
			start,
			query.limit === undefined ? undefined : start + Math.max(0, Math.floor(query.limit)),
		);
		return { items, total: matched.length, pathMatches, ...snippetsOf(db, items, filter.text) };
	}
	const total = backlog.countItems(db, filter);
	const limit = query.limit === undefined ? -1 : Math.max(0, Math.floor(query.limit));
	const pathTokens = query.sort === undefined && filter.text ? extractQueryPathTokens(filter.text) : [];
	if (pathTokens.length > 0) {
		const matchedRefs = recordAnchors.matchingRecordIds(db, repo, "backlog", pathTokens, 50);
		const rows = backlog.listItems(db, filter, -1, 0, sort) as Row<State>[];
		const seenSeqs = new Set(rows.map((r) => r.seq));
		const extraRefs = matchedRefs.filter((ref) => {
			const seq = parseRef(ref);
			return seq !== undefined && !seenSeqs.has(seq);
		});
		const extraRows = extraRefs.length
			? (backlog.listItems(
					db,
					filterOf(db, repo, {
						...query,
						query: undefined,
						ids: query.ids
							? extraRefs.filter((ref) => query.ids!.some((id) => parseRef(id) === parseRef(ref)))
							: extraRefs,
					}),
					-1,
					0,
				) as Row<State>[])
			: [];
		const combined = enrichItems(db, repo, [...rows, ...extraRows].map(toItem));
		const anchorsByRef = recordAnchors.byRecordIds(
			db,
			repo,
			"backlog",
			combined.map((item) => item.ref),
		);
		// 1.35x path-anchor priority: items with matching RecordAnchors rank ahead of unanchored text matches.
		const boosted = combined.map((item, idx) => ({
			item,
			idx,
			anchored: anchorMatchesQueryPaths(anchorsByRef.get(item.ref) ?? [], pathTokens) ? 1 : 0,
		}));
		boosted.sort((a, b) => b.anchored - a.anchored || a.idx - b.idx);
		const start = query.offset ?? 0;
		const paged =
			limit < 0 ? boosted.slice(start).map((b) => b.item) : boosted.slice(start, start + limit).map((b) => b.item);
		return { items: paged, total: combined.length, ...snippetsOf(db, paged, filter.text) };
	}
	const rows = backlog.listItems(db, filter, limit, query.offset ?? 0, sort) as Row<State>[];
	const items = enrichItems(db, repo, rows.map(toItem));
	return { items, total, ...snippetsOf(db, items, filter.text) };
}

/** How many items a listing matches, by state (a closed item counts as `closed`), priority and type. */
export interface ItemStats {
	total: number;
	states: Record<string, number>;
	priorities: Record<number, number>;
	types: Record<string, number>;
}

/**
 * The counts of the items `list` would return for `query`, without rows, limit or offset. One grouped read; with
 * `paths`, the matched items are tallied instead, since path matching reads each item's paths, evidence and links.
 */
export function stat(db: Db, repo: string, query: ListQuery = {}): ItemStats {
	const { limit: _limit, offset: _offset, ...every } = query;
	const groups = pathQueries(query).length
		? list(db, repo, every).items.map((item) => ({
				state: item.closed ? "closed" : item.state,
				priority: item.priority,
				type: item.type,
				n: 1,
			}))
		: backlog.statItems(db, filterOf(db, repo, every));
	const stats: ItemStats = { total: 0, states: {}, priorities: {}, types: {} };
	for (const group of groups) {
		const n = group.n;
		stats.total += n;
		stats.states[group.state] = (stats.states[group.state] ?? 0) + n;
		stats.priorities[group.priority] = (stats.priorities[group.priority] ?? 0) + n;
		stats.types[group.type] = (stats.types[group.type] ?? 0) + n;
	}
	return stats;
}

/** How many items sit in each state and how many epics (by the state their items give them): the footer's and the board's counts. */
export function counts(db: Db, repo: string): BacklogCounts {
	return summarizeCounts(
		backlog.countHeads(db, repo).map((row) => ({
			key: String(row.id),
			type: row.type,
			state: row.state as State,
			closed: row.closed === 1,
			...(row.parent_id === null ? {} : { parent: String(row.parent_id) }),
		})),
	);
}

/** The newest `limit` notes after skipping `offset` of them, oldest first; a negative `limit` is every note. */
export function notes(db: Db, item: Item, limit = 10, offset = 0, kind?: NoteKind): Note[] {
	const rows = backlog.notesPage(db, item.rowId, limit, offset, kind) as unknown as Note[];
	return rows.reverse().map((row) => ({ at: row.at, author: row.author, kind: row.kind, text: row.text }));
}

/** An item's comments, oldest first, marked with the item's ref. */
export function comments(db: Db, repo: string, ref: string): BacklogComment[] {
	const item = getItem(db, repo, ref);
	if (!item) throw new BacklogError(noItemText(ref));
	return backlog.commentsOf(db, item.rowId).map((row) => ({ ...row, backlogId: item.ref }));
}

/**
 * The repository's audit trail, oldest first, redacted: the newest `limit` rows; `ref` narrows it to one item, `before`
 * to ids below it. `archived` (the same columns, read from the history archive) is merged in by id; a row in both
 * (archived, not yet deleted) is read once.
 */
function safeJson<T>(raw: string | number | null | undefined, fallback: T): T {
	if (typeof raw !== "string") return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export function audit(
	db: Db,
	repo: string,
	ref?: string,
	limit = 500,
	before?: number,
	archived: ReadonlyArray<Record<string, string | number | null>> = [],
	current?: ReturnType<typeof backlog.auditRows>,
): BacklogAudit[] {
	const size = Math.max(1, Math.min(500, Math.floor(limit)));
	const rows = current ?? backlog.auditRows(db, repo, ref, before, size);
	const stored = new Set(rows.map((row) => Number(row.id)));
	const merged = [...rows, ...archived.filter((row) => !stored.has(Number(row.id)))]
		.sort((a, b) => Number(b.id) - Number(a.id))
		.slice(0, size);
	return redactValue(
		merged.reverse().map((row) => ({
			id: Number(row.id),
			backlogId: String(row.backlog_id),
			at: Number(row.at),
			actor: safeJson<BacklogAudit["actor"]>(row.actor, { id: "unknown", kind: "agent" }),
			action: String(row.action),
			entity: String(row.entity),
			before: row.before_value ? safeJson(row.before_value, null) : null,
			after: row.after_value ? safeJson(row.after_value, null) : null,
		})),
	);
}

export function noteCount(db: Db, item: Item, kind?: NoteKind): number {
	return backlog.noteCount(db, item.rowId, kind);
}

/** `assignee` when it is a session whose process still runs, else undefined (a finished session's claim can be taken over). */
/**
 * Whether `actor`, a subagent started for one item, may also touch `item`: its coordinator handed it over while it runs
 * (`sendMessage` with `item`).
 */
export function handedTo(db: Db, actor: { id: string }, item: Pick<Item, "rowId">): boolean {
	return itemHandoffs.holds(db, actor.id, item.rowId);
}

export function liveHolder(db: Db, assignee: string, timer = false): string | undefined {
	const pid = sessionRunningPid(db, assignee, timer);
	return pid !== undefined && pid !== process.pid ? assignee : undefined;
}

/** Subset of `assignees` whose session processes still run, in one database read (`timer` skips synchronous `ps`). */
export function liveHolders(db: Db, assignees: readonly string[], timer = false): Set<string> {
	const unique = [...new Set(assignees)];
	if (!unique.length) return new Set();
	const rows = sessions.pidsOf(sessionRowsOf(db), unique);
	const live = new Set<string>();
	for (const [id, row] of rows) {
		const pid =
			row.pid != null && (timer ? liveProcess(row.pid, row.pid_started) : runningPid(row.pid, row.pid_started))
				? row.pid
				: undefined;
		if (pid !== undefined && pid !== process.pid) live.add(id);
	}
	return live;
}
