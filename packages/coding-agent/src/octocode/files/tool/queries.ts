import { type Static, Type } from "typebox";
import { StringEnum } from "@octocodeai/octocode-ai";
import type { ToolContext } from "../../../core/features/index.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { mainGoalSchema, reasonSchema } from "../../shared/reason.ts";
import { elisionMarkers } from "../../shared/util.ts";
import { escapeRegExp } from "@octocodeai/octocode-common/regexp";
import type { QueryOutcome } from "../outcome.ts";
import { fileShapeError, FLAT_CHANGE_FIELDS } from "../../tool-input/file-shape.ts";

/** The `file` tool's parameters and the text of its outcomes, shared with the `edit` tool. */

/** One exact replacement: an `edit` tool query's `edits` item, also what a patch update becomes. */
export const Edit = Type.Object({
	oldText: Type.String({ description: "Exact text to replace" }),
	newText: Type.String(),
	line: Type.Optional(Type.Integer({ description: "Whole line of oldText, 1-based. Requires sourceSha256" })),
	sourceSha256: Type.Optional(Type.String({ description: "With line only. Digest from full read or write" })),
	replaceAll: Type.Optional(Type.Boolean({ description: "Every match. Omit line and sourceSha256" })),
});

// One flat object, not a union per `type`: strict tool calling takes no object unions, and no size bounds. Which
// operands go with which `type` is checked when the call runs (`fileShapeError`) before any changes are applied.
const Query = Type.Object({
	reason: Type.Optional(Type.String({ description: "Only if not the call's reason" })),
	type: StringEnum(["write", "delete"] as const, {
		description: "write: content or fromAttachment. delete: path only",
	}),
	path: Type.String({ description: "File path" }),
	content: Type.Optional(Type.String({ description: "write: complete file content" })),
	fromAttachment: Type.Optional(Type.String({ description: "write: SHA-256 of team mail" })),
});

export const Params = Type.Object({
	queries: Type.Optional(Type.Array(Query)),
	patch: Type.Optional(Type.String({ description: "Codex apply_patch text" })),
	reason: reasonSchema(),
	mainGoal: Type.Optional(mainGoalSchema()),
});

/**
 * A query after preparation: an `edit` tool query or a patch update is an `edit`; an attachment write may now carry
 * both its reference and the checked text.
 */
export const MAX_LARGE_FILE_BYTES = 8 * 1024 * 1024;

export interface FileQuery {
	type: "edit" | Static<typeof Query>["type"];
	path: string;
	movePath?: string;
	reason: string;
	edits?: Static<typeof Edit>[];
	content?: string;
	fromAttachment?: string;
}

/**
 * The call's arguments with a change that has no `reason` taking the call's. A call with no `reason` of its own whose every change has
 * one takes theirs, joined, instead of failing validation: the reasons were given, only one level lower.
 */
export function prepareChangeArguments(sent: unknown): Static<typeof Params> {
	if (!isRecord(sent)) return sent as Static<typeof Params>;
	const args = wrapFlatChange(sent);
	const shapeError = fileShapeError(args);
	if (shapeError) throw shapeError;
	return withQueryReasons(args) as Static<typeof Params>;
}

/**
 * One change sent at the root (`{type, path, content}`) is exactly one query: wrap it. Only a write or delete with a
 * path and no `queries` or `patch`. Keep conflicting edits inside the query for fileShapeError to reject.
 */
function wrapFlatChange(args: Record<string, unknown>): Record<string, unknown> {
	if (args.queries !== undefined || args.patch !== undefined) return args;
	if ((args.type !== "write" && args.type !== "delete") || typeof args.path !== "string") return args;
	const query = Object.fromEntries(
		FLAT_CHANGE_FIELDS.filter((name) => args[name] !== undefined).map((n) => [n, args[n]]),
	);
	const rest = Object.fromEntries(
		Object.entries(args).filter(([name]) => !(FLAT_CHANGE_FIELDS as readonly string[]).includes(name)),
	);
	return { ...rest, queries: [query] };
}

/** `args` with each query lacking a `reason` given the call's, and a call lacking one given its queries', joined. */
export function withQueryReasons(args: Record<string, unknown>): Record<string, unknown> {
	let renamed = args;
	const sent: unknown = renamed.queries;
	if (!Array.isArray(sent)) return renamed;
	if (renamed.reason === undefined && sent.length > 0) {
		const given = sent.map((query: unknown) => (isRecord(query) ? query.reason : undefined));
		if (given.every((reason) => typeof reason === "string" && reason.trim()))
			renamed = { ...renamed, reason: [...new Set(given as string[])].join("; ") };
	}
	const queries = sent.map((query: unknown) => {
		if (!isRecord(query)) return query;
		const named = query;
		return named.reason === undefined && typeof renamed.reason === "string"
			? { ...named, reason: renamed.reason }
			: named;
	});
	return { ...renamed, queries };
}

export interface PreparedChange {
	query: FileQuery;
	mode: "edit" | "write" | "delete";
	digest: string | null;
	canonicalPath?: string;
}

export interface FileReplacementOwner {
	/** Whether a hook may replace this call's input; `tool` is the change tool called (`file`, `edit`). */
	enabled(input: Record<string, unknown>, cwd: string, tool: string): boolean;
	refresh(ctx: ToolContext): Promise<void>;
	committed?(id: string, input: Record<string, unknown>, cwd: string): void;
}

/** The batch's `purpose`: what its changes' `reason` fields say, in order; none when they say nothing (the assistant's message then stands in). */
export function changePurpose(queries: readonly Pick<FileQuery, "reason">[]): {
	purpose?: string;
} {
	const said = [...new Set(queries.map((query) => query.reason?.trim()).filter(Boolean))];
	return said.length > 0 ? { purpose: said.join("; ") } : {};
}

/** The first output-cut placeholder a change would add to the file (one already in the file or the replaced text is fine). */
export function copiedElision(
	query: Pick<FileQuery, "type" | "edits" | "content">,
	original: string,
): string | undefined {
	const added =
		query.type === "write"
			? [{ oldText: "", newText: query.content ?? "" }]
			: query.type === "edit"
				? (query.edits ?? [])
				: [];
	for (const { oldText, newText } of added) {
		const found = elisionMarkers(newText).find((marker) => !oldText.includes(marker) && !original.includes(marker));
		if (found) return found;
	}
	return undefined;
}

/** Octocode's messages end with "in <path>." or "to <path>"; the outcome line already names the path. */
function withoutPath(message: string, file: string): string {
	return message.replace(new RegExp(`\\s+(?:in|to) ${escapeRegExp(file)}\\.?$`), "").replace(/^Successfully /, "");
}

export function formatOutcomes(outcomes: QueryOutcome[]): string {
	return outcomes
		.map(
			(outcome, index) =>
				`${index + 1}. ${outcome.ok ? "OK" : "FAILED"} ${outcome.type} ${outcome.path}: ${outcome.ok ? withoutPath(outcome.message, outcome.path) : outcome.message}${outcome.ok && outcome.sourceSha256 ? ` sourceSha256=${outcome.sourceSha256}` : ""}`,
		)
		.join("\n");
}

/**
 * The text of a `file` result. A `queries` batch (`total` queries, more than one) in which any failed starts with
 * "k of n failed", so a partly applied batch does not read as done; a single query and a patch (which stops at its
 * first failure) keep the plain list.
 */
export function batchText(outcomes: QueryOutcome[], failed: number, total?: number): string {
	const list = formatOutcomes(outcomes);
	return failed > 0 && total !== undefined && total > 1 ? `${failed} of ${total} failed\n${list}` : list;
}
