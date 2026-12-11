import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { MEMORY_KINDS } from "../record.ts";
import { replyObject } from "../file/passes.ts";

/**
 * The only changes a database consolidation pass may make, as a model proposes them (mem0's ADD / UPDATE / DELETE /
 * NONE, with a supersede that links and a split of a note that covers several topics): validated against the notes the model was shown before
 * anything is applied, so one bad op refuses the whole reply.
 */

/** Operations that change something, per run. */
export const MAX_DB_OPS = 10;

const Id = Type.Integer({ minimum: 1 });
const kinds = Type.Union(MEMORY_KINDS.map((kind) => Type.Literal(kind)));
const Title = Type.String({ minLength: 3, maxLength: 200 });
const Body = Type.String({ maxLength: 800 });
const Keywords = Type.String({ maxLength: 120 });

const DB_OP_SCHEMAS = {
	add: Type.Object(
		{
			op: Type.Literal("add"),
			scope: Type.Union([Type.Literal("project"), Type.Literal("workspace")]),
			kind: kinds,
			title: Title,
			body: Body,
			keywords: Type.Optional(Keywords),
		},
		{ additionalProperties: false },
	),
	merge: Type.Object(
		{
			op: Type.Literal("merge"),
			targets: Type.Array(Id, { minItems: 2, maxItems: 6 }),
			title: Title,
			body: Body,
			keywords: Type.Optional(Keywords),
			kind: Type.Optional(kinds),
		},
		{ additionalProperties: false },
	),
	supersede: Type.Object(
		{ op: Type.Literal("supersede"), old: Id, by: Id, reason: Type.String({ minLength: 3, maxLength: 500 }) },
		{ additionalProperties: false },
	),
	promote: Type.Object(
		{ op: Type.Literal("promote"), id: Id, evidence: Type.String({ minLength: 8, maxLength: 500 }) },
		{ additionalProperties: false },
	),
	split: Type.Object(
		{
			op: Type.Literal("split"),
			id: Id,
			parts: Type.Array(
				Type.Object(
					{ title: Title, body: Body, keywords: Type.Optional(Keywords), kind: Type.Optional(kinds) },
					{ additionalProperties: false },
				),
				{ minItems: 2, maxItems: 4 },
			),
		},
		{ additionalProperties: false },
	),
	noop: Type.Object({ op: Type.Literal("noop") }, { additionalProperties: false }),
} as const;
const DB_OP_NAMES = Object.keys(DB_OP_SCHEMAS).join(", ");
const DbOpSchema = Type.Union([
	DB_OP_SCHEMAS.add,
	DB_OP_SCHEMAS.merge,
	DB_OP_SCHEMAS.supersede,
	DB_OP_SCHEMAS.promote,
	DB_OP_SCHEMAS.split,
	DB_OP_SCHEMAS.noop,
]);
const ReplyEnvelopeSchema = Type.Object(
	{ ops: Type.Array(Type.Unknown(), { maxItems: 40 }) },
	{ additionalProperties: false },
);

export type DbOp = Static<typeof DbOpSchema>;

/** The ids a reply may name, by the role the prompt gave them. */
export interface ShownNotes {
	/** Saved notes in a cluster: what `merge` and `supersede` may name. */
	notes: ReadonlySet<number>;
	/** Pending candidates: what `promote` may name. */
	candidates: ReadonlySet<number>;
	/** Long notes that may cover several topics: what `split` may name. */
	long: ReadonlySet<number>;
}

function checkOp(op: DbOp, shown: ShownNotes): string | undefined {
	const known = (ids: readonly number[], among: ReadonlySet<number>, what: string) => {
		const stray = ids.find((id) => !among.has(id));
		return stray === undefined ? undefined : `M${stray} is not ${what} shown`;
	};
	switch (op.op) {
		case "merge":
			return new Set(op.targets).size < op.targets.length
				? "merge names a note twice"
				: known(op.targets, shown.notes, "a note in a cluster");
		case "supersede":
			return op.old === op.by
				? "supersede names one note twice"
				: known([op.old, op.by], shown.notes, "a note in a cluster");
		case "promote":
			return known([op.id], shown.candidates, "a candidate");
		case "split":
			return known([op.id], shown.long, "a long note");
		default:
			return undefined;
	}
}

/** A reply's ops, or an Error naming every problem; nothing is applied on an error. `noop` ops are dropped. */
export function parseDbOps(text: string, shown: ShownNotes, maxOps = MAX_DB_OPS): DbOp[] {
	let value: unknown;
	try {
		value = replyObject(text);
	} catch (error) {
		throw new Error(`the reply is not JSON (${errorMessage(error)})`, { cause: error });
	}
	if (!Value.Check(ReplyEnvelopeSchema, value)) {
		const problems = [...Value.Errors(ReplyEnvelopeSchema, value)]
			.slice(0, 5)
			.map((error) => `${error.instancePath || "/"} ${error.message}`);
		throw new Error(`the reply is not {"ops": [...]} of valid ops: ${problems.join("; ")}`);
	}
	const schemaProblems: string[] = [];
	for (const [index, item] of value.ops.entries()) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			schemaProblems.push(`/ops/${index} must be object`);
			continue;
		}
		const op = (item as Record<string, unknown>).op;
		if (typeof op !== "string" || !Object.hasOwn(DB_OP_SCHEMAS, op)) {
			schemaProblems.push(`/ops/${index}/op must be one of ${DB_OP_NAMES} (got ${JSON.stringify(op) ?? "undefined"})`);
			continue;
		}
		const schema = DB_OP_SCHEMAS[op as keyof typeof DB_OP_SCHEMAS];
		if (!Value.Check(schema, item)) {
			for (const error of Value.Errors(schema, item)) {
				schemaProblems.push(`/ops/${index} (${op})${error.instancePath} ${error.message}`);
				if (schemaProblems.length >= 5) break;
			}
		}
		if (schemaProblems.length >= 5) break;
	}
	if (schemaProblems.length > 0)
		throw new Error(`the reply is not {"ops": [...]} of valid ops: ${schemaProblems.slice(0, 5).join("; ")}`);
	const ops = (value.ops as DbOp[]).filter((op) => op.op !== "noop");
	const problems = ops.flatMap((op, index) => {
		const problem = checkOp(op, shown);
		return problem ? [`op ${index + 1} (${op.op}): ${problem}`] : [];
	});
	if (problems.length > 0) throw new Error(problems.join("; "));
	if (ops.length > maxOps) throw new Error(`the reply has ${ops.length} ops, over the ${maxOps} allowed`);
	return ops;
}
