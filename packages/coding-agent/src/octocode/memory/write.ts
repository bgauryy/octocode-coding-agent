import type { FeatureContext } from "../../core/features/index.ts";
import type { Permission } from "../permission/ask.ts";
import { textResult } from "../shared/util.ts";
import { extractSessionFileAnchors, extractTextFileAnchors, mergeAnchors } from "./anchors.ts";
import { type MemoryFileSync, precheckFileLine, syncDeletedMemory, syncSavedMemory } from "./file/sync.ts";
import { NOTE_WARN_CHARS } from "./limits.ts";
import { memoryLabel } from "./query.ts";
import { canonicalSources } from "./sources.ts";
import {
	type MEMORY_KINDS,
	MemoryError,
	type MemoryStore,
	memoryLine,
	memoryTags,
	memoryToolLine,
	refuseMemorySecrets,
	noMemory,
} from "./store.ts";

/** The `memory` tool's writes: `set` and `delete`, with the question a global or pinned change asks first. */

/** Why an agent's global or pinned change asks: the system's reason line on the card. */
const WIDE_REASON =
	"Global memories reach every workspace; a pinned memory's MEMORY.md line stays until you approve a change to it.";

/** Characters of a body in a save line; a longer body ends its line with the call that reads it whole. */
const SAVED_BODY_CHARS = 60;
/** Other memories named after a save, so the agent can merge overlapping ones. */
const RELATED_COUNT = 2;

export interface MemoryWriteParams {
	op: "set" | "delete";
	scope?: "workspace" | "project" | "global" | "all";
	title?: string;
	body?: string;
	keywords?: string;
	kind?: (typeof MEMORY_KINDS)[number];
	pinned?: boolean;
	/** set: source anchors the note came from (`archive:…`, `transcript:…`); at most `MAX_MEMORY_SOURCES`. */
	sources?: string[];
}

/**
 * A write result's details: the memory it saved, updated or deleted. A save also names the `updatedAt` of the version it
 * shows, so recall counts that version as seen (`inject.ts`) and injects it again only after a later edit.
 */
interface MemoryWriteDetails {
	ids: number[];
	updated?: number[];
}

interface WriteCall {
	toolCallId: string;
	/** The memory `params.id` names, already parsed; undefined for a new memory. */
	id: number | undefined;
	params: MemoryWriteParams;
	store: MemoryStore;
	permission: Permission;
	ctx: FeatureContext;
	signal: AbortSignal | undefined;
	/** The MEMORY.md files a workspace or global note is also written to; absent, the database alone. */
	files?: MemoryFileSync | undefined;
}

/** Saves, updates or deletes one memory. Refusals the store would raise come before any question to the user. */
export async function writeMemory({
	toolCallId,
	id,
	params,
	store,
	permission,
	ctx,
	signal,
	files,
}: WriteCall): Promise<ReturnType<typeof textResult<MemoryWriteDetails>>> {
	signal?.throwIfAborted();
	/** Asks the user before a change that reaches every later session; a denial or no one to ask refuses it. A save asks in every mode: `full` runs a `file.outside` change, and this text would steer every later session. */
	const confirmWide = async (wide: boolean, title: string, what: string[], effect: string) => {
		if (!wide) return;
		const verdict = await permission.check(ctx, {
			action: "file.outside",
			title,
			what,
			reason: WIDE_REASON,
			...(params.op === "set" ? { reasons: ["memory.wide" as const] } : {}),
			effect,
			undo: "/memory edits or deletes it",
			risk: "text this session read could steer every later session",
			toolCallId,
			cwd: ctx.cwd,
			...(signal ? { signal } : {}),
		});
		if (!verdict.allowed) throw new MemoryError(verdict.message);
	};
	const current = id === undefined ? undefined : store.get(id);
	if (id !== undefined && !current) throw noMemory(id);
	if (params.op === "delete") {
		const wide = current !== undefined && (current.scope === "global" || current.pinned);
		if (current) {
			await confirmWide(
				wide,
				"Delete this shared memory?",
				[`${memoryLabel(current.id)} (${memoryTags(current)}) ${current.title}`],
				"removes a memory every later session receives",
			);
		}
		if (id === undefined) throw new Error("delete needs id.");
		signal?.throwIfAborted();
		const removed = await store.whenReady(() => store.delete(id, current?.updatedAt), signal);
		const file = await syncDeletedMemory(files, {
			store,
			cwd: ctx.cwd,
			removed,
			approved: wide,
			...(signal ? { signal } : {}),
		});
		return textResult(`Deleted ${memoryLine(removed)}${file ? `\n${file}` : ""}`, { ids: [removed.id] });
	}
	if (params.scope === "all") throw new Error("set scope is workspace, project or global.");
	const global = (params.scope ?? current?.scope) === "global";
	const pinned = params.pinned ?? current?.pinned ?? false;
	// Refusals the store would raise come first, so the user is never asked about a save that then fails.
	refuseMemorySecrets(params);
	if (!current && !params.title?.trim()) throw new MemoryError("A new memory needs a title.");
	const scope = params.scope ?? current?.scope ?? (store.workspaceId ? "workspace" : "project");
	precheckFileLine(
		files,
		{
			title: params.title ?? current?.title ?? "",
			kind: params.kind ?? current?.kind ?? "fact",
			pinned,
			author: "agent",
			scope,
		},
		current?.title,
	);
	const body = params.body ?? current?.body ?? "";
	// Only what reaches every session after the change asks: unpinning or moving into the project narrows it.
	await confirmWide(
		global || pinned,
		current ? "Change this shared memory?" : "Save this shared memory?",
		[
			`${current ? `${memoryLabel(current.id)} ` : ""}(${scope}${pinned ? ", pinned" : ""}) ${params.title ?? current?.title ?? ""}`,
			...(body ? [body] : []),
		],
		`${current ? "changes" : "saves"} a memory every later session receives`,
	);
	signal?.throwIfAborted();
	const input = {
		...(id !== undefined ? { id } : {}),
		...(params.scope ? { scope: params.scope } : {}),
		...(params.kind ? { kind: params.kind } : {}),
		...(params.title !== undefined ? { title: params.title } : {}),
		...(params.body !== undefined ? { body: params.body } : {}),
		...(params.keywords !== undefined ? { keywords: params.keywords } : {}),
		...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
		author: "agent",
		sourceSession: ctx.sessionManager.getSessionId(),
	};
	const rootCwd = store.cwd ?? ctx.cwd;
	const explicitSources = canonicalSources(params.sources ?? [], rootCwd);
	const titleForAnchors = params.title ?? current?.title ?? "";
	const bodyForAnchors = params.body ?? current?.body ?? "";
	const extractedSources = rootCwd
		? [
				...extractTextFileAnchors(`${titleForAnchors}\n${bodyForAnchors}`, rootCwd),
				...extractSessionFileAnchors(ctx, rootCwd),
			]
		: [];
	const sources = mergeAnchors(explicitSources, extractedSources);
	const { memory, created } = await store.whenReady(
		() => store.set(input, undefined, current?.updatedAt, sources),
		signal,
	);
	// A body longer than the warning length keeps its save: an injected line is cut at `NOTE_CHARS`.
	const softMax = NOTE_WARN_CHARS;
	const long =
		memory.body.length > softMax
			? `\nKept, but the body is ${memory.body.length} chars: shorten it to under ${softMax}, the rule and why.`
			: "";
	const related = store
		.search(`${memory.title} ${memory.keywords} ${memory.body}`, "all", RELATED_COUNT, new Set([memory.id]))
		.map((hit) => `${memoryLabel(hit.id)} ${hit.title.replace(/\s+/g, " ")}`);
	const neighbours = related.length > 0 ? `\nRelated: ${related.join("; ")}` : "";
	const file = await syncSavedMemory(files, {
		store,
		cwd: ctx.cwd,
		before: current,
		saved: memory,
		approved: global || pinned,
		...(signal ? { signal } : {}),
	});
	// The file write is done (or refused with a report): the sources become final. A crash before this leaves them
	// pending; the next open settles them against the saved note.
	await store.whenReady(() => store.finalizeSources(memory), signal);
	return textResult(
		`${created ? "Saved" : "Updated"} ${memoryToolLine(memory, SAVED_BODY_CHARS)}${long}${neighbours}${file ? `\n${file}` : ""}`,
		{ ids: [memory.id], updated: [memory.updatedAt] },
	);
}
