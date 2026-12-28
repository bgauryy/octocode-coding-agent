import path from "node:path";
import { StringEnum } from "@octocodeai/octocode-ai";
import { type TObject, type TSchema, Type } from "typebox";
import type { FeatureContext } from "../../../../core/features/index.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import type { Permission } from "../../../permission/ask.ts";
import { textResultDisplay } from "../../../render/display.ts";
import { timedTool, timingOf } from "../../../render/rows.ts";
import { resultBlock, toolHeader } from "../../../render/tool.ts";
import { type DigestChange, digestLine } from "../../../shared/change-digest.ts";
import { exclusive } from "../../../shared/locks.ts";
import { clip } from "../../../shared/text.ts";
import { contentText, textResult } from "../../../shared/util.ts";
import { batchEntries } from "../../../shared/batch.ts";
import { withReason, withoutReason } from "../../../shared/reason.ts";
import { MEMORY_TOOL_NAME } from "../../../memory/inject.ts";
import { parseMemoryId } from "../../../memory/query.ts";
import { compileQuery } from "../../../memory/safe-pattern.ts";
import { noteLabel, parseNoteId } from "../../../memory/session-notes.ts";
import {
	type AppendEntry,
	deleteNote,
	getNote,
	noteForPromotion,
	readNotes,
	saveNote,
} from "../../../memory/session-notes-tool.ts";
import type { MemoryFileSync } from "../../../memory/file/sync.ts";
import { getMemoriesByFilter, getMemory, readMemories } from "../../../memory/reads.ts";
import { MEMORY_KINDS, type MemoryStore } from "../../../memory/store.ts";
import { type MemoryWriteParams, writeMemory } from "../../../memory/write.ts";

/** Every field the full (non-subagent) schema accepts. */
type MemoryParams = Omit<MemoryWriteParams, "op" | "scope"> & {
	scope?: "session" | "workspace" | "project" | "global" | "all";
	op: "search" | "get" | "list" | "set" | "delete";
	id?: string;
	query?: string;
	limit?: number;
	cursor?: string;
	/** search: files the call works in. */
	paths?: string[];
	/** set/delete: several entries of the single-call fields, each written as its own call. */
	items?: Array<Omit<MemoryParams, "op" | "items">>;
};

interface MemoryDetails {
	/** A read: its op, how many memories it returned and the cursor that continues it. */
	mode?: "search" | "get" | "list";
	hits?: number;
	nextCursor?: string;
	/** A write: the memory it saved, updated or deleted, and the version a save shows (`MemoryWriteDetails`). */
	ids?: number[];
	updated?: number[];
}

const SCOPES = ["session", "workspace", "project", "global", "all"] as const;

/** The write path's parameters: everything but the session scope, which the session-note operations took. */
function durableParams(params: MemoryParams): Omit<MemoryWriteParams, "op"> {
	const { scope, ...rest } = params;
	return { ...rest, ...(scope && scope !== "session" ? { scope } : {}) };
}

/** The part of the team's edit log a search reads: the newest recorded changes of files (absolute). */
export interface RecentChanges {
	recent(files: string[], limit: number): Map<string, DigestChange[]>;
}

/** Last changes named per path, and paths per result. */
const CHANGES_PER_PATH = 3;
const MAX_PATHS = 8;

/** `src/a.ts changed: 2m ago swift-orca "why"` for the named `paths`; undefined when none changed. */
function changesOf(log: RecentChanges | undefined, paths: readonly string[], cwd: string): string | undefined {
	if (!log || paths.length === 0) return undefined;
	const named = paths.slice(0, MAX_PATHS);
	const absolute = (file: string) => path.resolve(cwd, file);
	const found = log.recent(named.map(absolute), CHANGES_PER_PATH);
	const line = digestLine(
		new Map([...found].map(([file, rows]) => [named.find((name) => absolute(name) === file) ?? file, rows])),
		Date.now(),
	);
	return line?.slice(1, -1);
}

/** Whether a read says which notes it wants, rather than all of them. */
const namesNotes = (params: MemoryParams, paths: readonly string[]): boolean =>
	Boolean(params.query?.trim() || params.keywords?.trim() || params.kind || params.pinned) || paths.length > 0;

/** `parameters` declaring `items`: entries of the other fields, shown short (`entryChecked` types them). */
function withItems<T extends TObject>(parameters: T): T {
	const items = {
		type: "array",
		items: { type: "object" },
		description: "Batch set [{title, body?, scope?}] or delete [{id}]. Share op and reason.",
	};
	return { ...parameters, properties: { ...parameters.properties, items } };
}

/** `parameters` with each `items` entry typed as a single set or delete: id, scope and the set fields, nothing else. */
function entryChecked(parameters: TObject): TSchema {
	const {
		op: _op,
		query: _query,
		keywords: _keywords,
		limit: _limit,
		cursor: _cursor,
		paths: _paths,
		...single
	} = parameters.properties;
	return Type.Object({
		...parameters.properties,
		items: Type.Optional(Type.Array(Type.Object(single, { additionalProperties: false }), { minItems: 1 })),
	});
}

/** `op`, then what the call names: an id, a title, keywords or a query. */
function callSummary(args: Record<string, unknown> | undefined): string {
	const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
	const pathsList = Array.isArray(args?.paths)
		? args.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).join(", ")
		: undefined;
	const detail = text(args?.id) ?? text(args?.title) ?? pathsList ?? text(args?.keywords) ?? text(args?.query) ?? "";
	return [text(args?.op) ?? "list", clip(detail, 100)].filter(Boolean).join(" ");
}

/** The ids a batch of delete replies names (`Deleted M3 (…) …`), in order. */
const deletedIds = (replies: string[]) => replies.map((text) => /^Deleted (\S+)/.exec(text)?.[1] ?? "?").join(", ");

/**
 * The `memory` tool: durable notes of this workspace (`store.ts`). The main session searches, reads, saves and deletes;
 * a subagent only reads, so its schema leaves out `set`, `delete` and the fields only a save takes. Reads run side by
 * side; writes run one at a time.
 */
export function createMemoryTool(
	storeFor: (ctx: FeatureContext) => MemoryStore,
	options: {
		isSubagent: boolean;
		permission: Permission;
		appendEntry?: AppendEntry;
		files?: MemoryFileSync;
		/** The workspace's edit log: a search naming `paths` lists their last recorded changes. */
		editLog?: () => RecentChanges | undefined;
	},
) {
	const subagent = options.isSubagent;
	const ops = subagent ? (["search", "get", "list"] as const) : (["search", "get", "list", "set", "delete"] as const);
	const write = exclusive(writeMemory);
	// Session-note writes share the memory writes' queue: an id is chosen from the notes the previous write appended.
	const queued = exclusive(async (run: () => unknown) => run());
	const writeNoteOp = <R>(run: () => R) => queued(run) as Promise<Awaited<R>>;
	const parameters = Type.Object({
		op: StringEnum(ops, {
			description: subagent
				? "Read only. Report corrections to the coordinator."
				: "set adds by title, updates by id. Merge near-duplicates. delete needs id. Global/pinned ask user.",
		}),
		id: Type.Optional(
			Type.String({
				description: subagent
					? "M<n>, or S<n> for a session note"
					: "M<n>, or session note S<n> (set with a durable scope moves it)",
			}),
		),
		query: Type.Optional(
			Type.String({
				description: "search: case-insensitive regex (≤200 chars; no nested repeats like (a+)+, backreferences)",
			}),
		),
		keywords: Type.Optional(
			Type.String({
				description: subagent
					? "search: topic, by words and meaning"
					: "search: topic, by words and meaning; set: terms",
			}),
		),
		scope: Type.Optional(
			StringEnum(SCOPES, {
				description: subagent ? "search/list: default all" : "set: default workspace; search/list: all",
			}),
		),
		// A subagent only reads: the set-only fields would only cost context.
		...(subagent
			? {}
			: {
					title: Type.Optional(
						Type.String({
							description: "set: one-line rule and why (its MEMORY.md line); recall may cut body",
						}),
					),
					body: Type.Optional(
						Type.String({
							description: "set: short",
						}),
					),
					sources: Type.Optional(
						Type.Array(Type.String(), {
							description: "set: ≤8 anchors",
						}),
					),
				}),
		kind: Type.Optional(
			StringEnum(MEMORY_KINDS, {
				description: subagent ? "filter" : "set: default fact; reference: URL, ticket. Reads: filter",
			}),
		),
		pinned: Type.Optional(Type.Boolean({ description: subagent ? "filter" : "set: listed first. Reads: filter" })),
		limit: Type.Optional(Type.Integer({ description: "1–50 (default 10)" })),
		cursor: Type.Optional(Type.String({ description: "search/list: next page" })),
		paths: Type.Optional(Type.Array(Type.String(), { description: "search: files, folders, URLs; their notes first" })),
	});
	return timedTool({
		name: MEMORY_TOOL_NAME,
		roleVariant: true,
		label: "Memory",
		promptSnippet: renderPrompt("tools/memory/snippet.md"),
		// One description for every role (it leads the cached tool list); `op` and the field texts say what this one may do.
		description:
			"Search saved notes before planning or re-deciding. Use get for a full note, archive for past sessions. Subagents read only.",
		promptGuidelines: renderPrompt("tools/memory/guidelines.md", { subagent }).split("\n"),
		// The main session's `items` batches set or delete; each entry is held to the single call's write fields.
		parameters: subagent ? parameters : withItems(parameters),
		...(subagent ? {} : { validationParameters: withReason(entryChecked(parameters)) }),
		// Read-only `get`, `list`, and `search` run beside other reads; `set` and `delete` serialize safely.
		concurrency: (args) => (args.op === "get" || args.op === "list" || args.op === "search" ? "shared" : "exclusive"),
		display(input) {
			const head = { title: "Memory", summary: callSummary(input.args), kind: "search" as const, blocks: [] };
			return textResultDisplay(head, input);
		},
		renderCall(args, theme, context) {
			return toolHeader(theme, context, "Memory", callSummary(args));
		},
		renderResult(result, _options, theme, context) {
			const [head = "", ...rest] = contentText(result.content).split("\n");
			return resultBlock(theme, context, { summary: head, body: rest.join("\n").trim(), ...timingOf(result.details) });
		},
		async execute(toolCallId, input, signal, _onUpdate, ctx) {
			// The subagent schema omits the set-only fields; set is refused there before they are read.
			const params = input as MemoryParams;
			signal?.throwIfAborted();
			const store = storeFor(ctx);
			switch (params.op) {
				case "set":
				case "delete": {
					if (subagent) throw new Error("Memory is read-only in a subagent: report it to your coordinator instead.");
					const op = params.op;
					const { items, op: _op, ...shared } = withoutReason(params);
					if (items === undefined) return writeOne({ ...params, op }, toolCallId, store, ctx, signal);
					if (Object.values(shared).some((value) => value !== undefined))
						throw new Error("items carries each entry's fields: move the others into the entries.");
					return batchEntries(
						items,
						(entry, index) => entry.id ?? (entry.title ? `"${clip(entry.title, 60)}"` : `items[${index}]`),
						(entry) => writeOne({ ...entry, op }, toolCallId, store, ctx, signal),
						{
							operation: op,
							verb: op === "set" ? "Saved" : "Deleted",
							signal,
							// A deleted note's body is gone from the reply: the count and ids settle a batch of deletes.
							...(op === "delete" ? { condense: deletedIds } : {}),
						},
					);
				}
				case "get": {
					if (params.id) {
						const note = parseNoteId(params.id);
						if (note !== undefined) return getNote(ctx, note);
						return textResult<MemoryDetails>(await getMemory(store, params.id, ctx.cwd), { mode: "get", hits: 1 });
					}
					const paths = (params.paths ?? []).map((file) => file.trim()).filter(Boolean);
					if (!namesNotes(params, paths)) throw new Error("get needs id, paths, keywords, query, kind or pinned.");
					if (params.query?.trim()) compileQuery(params.query.trim());
					if (params.scope === "session") {
						const notes = readNotes(ctx, { ...params, paths });
						return textResult<MemoryDetails>(notes.text, { mode: "get", hits: notes.hits });
					}
					const notes = (params.scope ?? "all") === "all" ? readNotes(ctx, { ...params, paths }) : undefined;
					const loaded = await getMemoriesByFilter(
						store,
						{ ...params, paths, scope: params.scope ?? "all" },
						signal,
						ctx.cwd,
					);
					const changed = changesOf(options.editLog?.(), paths, ctx.cwd);
					const prefix = [changed, notes && notes.hits > 0 ? notes.text : ""].filter(Boolean).join("\n\n");
					return textResult<MemoryDetails>(prefix ? `${prefix}\n\n${loaded.text}` : loaded.text, {
						mode: "get",
						hits: loaded.hits + (notes?.hits ?? 0),
						...(loaded.ids.length > 0 ? { ids: loaded.ids, updated: loaded.updated } : {}),
					});
				}
				case "search":
				case "list": {
					const paths = (params.paths ?? []).map((file) => file.trim()).filter(Boolean);
					if (params.op === "search" && !namesNotes(params, paths))
						throw new Error("Memory search needs query, keywords, paths, kind or pinned.");
					// An invalid regular expression names the fix before any row is read.
					if (params.query?.trim()) compileQuery(params.query.trim());
					const { op } = params;
					if (params.scope === "session") {
						const notes = readNotes(ctx, { ...params, paths });
						return textResult<MemoryDetails>(notes.text, { mode: op, hits: notes.hits });
					}
					// With scope all (the default) the session's notes come first on the first page.
					const notes =
						(params.scope ?? "all") === "all" && !params.cursor ? readNotes(ctx, { ...params, paths }) : undefined;
					const read = await readMemories(
						store,
						{ ...params, paths, scope: params.scope ?? "all", op },
						signal,
						ctx.cwd,
					);
					const more = read.cursor
						? `\n\nMore memories remain. Continue with cursor ${read.cursor} and the same query, keywords and scope.`
						: "";
					const changed = op === "search" ? changesOf(options.editLog?.(), paths, ctx.cwd) : undefined;
					return textResult<MemoryDetails>(
						`${changed ? `${changed}\n\n` : ""}${notes && notes.hits > 0 ? `${notes.text}\n\n` : ""}${read.text}${more}`,
						{
							mode: op,
							hits: read.hits + (notes?.hits ?? 0),
							...(read.cursor ? { nextCursor: read.cursor } : {}),
						},
					);
				}
				default: {
					// Unreachable by type, but the op is model input at runtime.
					const unknown: never = params.op;
					throw new Error(`Unknown op ${JSON.stringify(unknown)}.`);
				}
			}
		},
	});

	/** One set or delete: a session note, a promotion to a durable scope, or a durable memory write. */
	function writeOne(
		params: MemoryParams & { op: "set" | "delete" },
		toolCallId: string,
		store: MemoryStore,
		ctx: FeatureContext,
		signal: AbortSignal | undefined,
	) {
		const { op } = params;
		if (op === "delete" && !params.id?.trim()) throw new Error("delete needs id.");
		const note = parseNoteId(params.id);
		if (params.id !== undefined && note !== undefined) {
			if (op === "delete") return writeNoteOp(() => deleteNote(ctx, options.appendEntry, note));
			if (params.scope === undefined || params.scope === "session")
				return writeNoteOp(() => saveNote({ ctx, append: options.appendEntry, id: note, params }));
			if (params.scope === "all") throw new Error("set scope is session, workspace, project or global.");
			// Promotion: the write path saves the durable memory (duplicate, secret and approval checks), then the note goes.
			return writeNoteOp(async () => {
				const saved = noteForPromotion(ctx, note);
				const durable = await write({
					toolCallId,
					id: undefined,
					params: {
						...durableParams(params),
						op: "set",
						title: params.title ?? saved.title,
						body: params.body ?? saved.body,
						kind: params.kind ?? saved.kind,
					},
					store,
					permission: options.permission,
					ctx,
					signal,
					files: options.files,
				});
				deleteNote(ctx, options.appendEntry, note);
				return textResult<MemoryDetails>(
					`${durable.content[0]?.text ?? ""}\nPromoted from ${noteLabel(note)}: that session note is removed.`,
					{
						ids: durable.details?.ids ?? [],
						...(durable.details?.updated ? { updated: durable.details.updated } : {}),
					},
				);
			});
		}
		if (params.scope === "session") {
			if (params.id !== undefined)
				throw new Error(`"${params.id}" is a memory: a memory cannot move into the session scope.`);
			return writeNoteOp(() => saveNote({ ctx, append: options.appendEntry, id: undefined, params }));
		}
		const id = params.id === undefined ? undefined : parseMemoryId(params.id);
		if (params.id !== undefined && id === undefined)
			throw new Error(`"${params.id}" is not a memory id (M<n> or S<n>).`);
		return write({
			toolCallId,
			id,
			params: { ...durableParams(params), op },
			store,
			permission: options.permission,
			ctx,
			signal,
			files: options.files,
		});
	}
}
