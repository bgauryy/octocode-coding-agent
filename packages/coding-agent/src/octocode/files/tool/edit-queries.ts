import { type Static, Type } from "typebox";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { mainGoalSchema, reasonSchema } from "../../shared/reason.ts";
import { editShapeError } from "../../tool-input/edit-shape.ts";
import { Edit, type FileQuery, withQueryReasons } from "./queries.ts";

/** The `edit` tool's parameters: exact replacements, grouped by file. */

const EditQuery = Type.Object({
	reason: Type.Optional(Type.String({ description: "Only if not the call's reason" })),
	path: Type.String({ description: "File path" }),
	edits: Type.Array(Edit, { description: "Non-overlapping" }),
});

export const EditParams = Type.Object({
	queries: Type.Array(EditQuery),
	reason: reasonSchema(),
	mainGoal: Type.Optional(mainGoalSchema()),
});

/** Validate the declared query shape and give each query the call's reason when omitted. */
export function prepareEditArguments(args: unknown): Static<typeof EditParams> {
	if (!isRecord(args)) return args as Static<typeof EditParams>;
	const shapeError = editShapeError(args);
	if (shapeError) throw shapeError;
	return withQueryReasons(args) as Static<typeof EditParams>;
}

/** The engine's queries for an `edit` call: every query is an `edit`. */
export const editQueries = (params: { queries?: unknown }): FileQuery[] =>
	(Array.isArray(params.queries) ? params.queries : []).map((query) => ({ ...(query as FileQuery), type: "edit" }));
