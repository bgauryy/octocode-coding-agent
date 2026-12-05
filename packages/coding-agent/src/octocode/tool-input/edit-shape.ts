import { isRecord } from "@octocodeai/octocode-contracts/guards";

/**
 * The refusal for an `edit` call whose queries are not exact replacements, or undefined when the shape is right. Each
 * query is `{path, edits: [{oldText, newText}]}`; a write or delete belongs to the `file` tool.
 */
export function editShapeError(args: Record<string, unknown>): Error | undefined {
	if (args.patch !== undefined)
		return new Error("edit takes no patch: send a patch with the `file` tool. Nothing was changed.");
	if (!Array.isArray(args.queries))
		return new Error(
			"edit takes queries: an array, one object per file: {path, edits: [{oldText, newText}]}. Nothing was changed.",
		);
	if (args.queries.length === 0)
		return new Error("No queries: pass at least one {path, edits: [{oldText, newText}]}. Nothing was changed.");
	for (const query of args.queries) {
		if (!isRecord(query)) continue;
		if (query.type === "write" || query.type === "delete")
			return new Error(
				`edit takes only exact replacements: send a ${query.type} with the \`file\` tool. Nothing was changed.`,
			);
		if (
			!Array.isArray(query.edits) ||
			!query.edits.length ||
			query.content !== undefined ||
			query.fromAttachment !== undefined
		)
			return new Error(
				"Each edit query takes path and edits: [{oldText, newText}]; omit content and fromAttachment. Use replaceAll: true inside the replacement for every match. Nothing was changed.",
			);
	}
	return undefined;
}

/** Refuses an `edit` call that is not one or more exact-replacement queries, with the text the tool itself gives. */
export function validateEditInput(input: Record<string, unknown>): void {
	const shapeError = editShapeError(input);
	if (shapeError) throw shapeError;
}
