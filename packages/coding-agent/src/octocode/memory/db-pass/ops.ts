import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { replyObject } from "../file/passes.ts";
import { parseMemoryId } from "../query.ts";
import { MEMORY_KINDS } from "../record.ts";

/**
 * The only changes a database consolidation pass may make, as a model proposes them (mem0's ADD / UPDATE / DELETE /
 * NONE, with a supersede that links and a split of a note that covers several topics): validated against the notes the model was shown before
 * anything is applied; an op that fails is refused alone, and a reply with no valid op changes nothing.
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
} as const;
const DB_OP_NAMES = Object.keys(DB_OP_SCHEMAS).join(", ");
const DbOpSchema = Type.Union([
	DB_OP_SCHEMAS.add,
	DB_OP_SCHEMAS.merge,
	DB_OP_SCHEMAS.supersede,
	DB_OP_SCHEMAS.promote,
	DB_OP_SCHEMAS.split,
]);
const ReplyEnvelopeSchema = Type.Object(
	{ ops: Type.Array(Type.Unknown(), { maxItems: 40 }) },
	{ additionalProperties: false },
);

export type DbOp = Static<typeof DbOpSchema>;

/** The ids a reply may name, by the role the prompt gave them: `merge` and `supersede` take any of the three, `promote` and `split` their own. */
export interface ShownNotes {
	/** Saved notes in a cluster. */
	notes: ReadonlySet<number>;
	/** Pending candidates in a cluster: what `promote` may name. */
	candidates: ReadonlySet<number>;
	/** Long notes that may cover several topics: what `split` may name. */
	long: ReadonlySet<number>;
}

/** The notes `op` retires: no two ops of a reply may retire one note. */
const retiredBy = (op: DbOp): readonly number[] => {
	switch (op.op) {
		case "merge":
			return op.targets;
		case "supersede":
			return [op.old];
		case "split":
			return [op.id];
		default:
			return [];
	}
};

function checkOp(
	op: DbOp,
	shown: ShownNotes,
	allShown: ReadonlySet<number>,
	retiring: ReadonlySet<number>,
): string | undefined {
	const known = (ids: readonly number[], among: ReadonlySet<number>, what: string) => {
		const stray = ids.find((id) => !among.has(id));
		return stray === undefined ? undefined : `M${stray} is not ${what} shown`;
	};
	const taken = retiredBy(op).find((id) => retiring.has(id));
	if (taken !== undefined) return `M${taken} is already changed by an earlier op`;
	switch (op.op) {
		case "merge":
			return new Set(op.targets).size < op.targets.length
				? "merge names a note twice"
				: known(op.targets, allShown, "a note");
		case "supersede":
			return op.old === op.by ? "supersede names one note twice" : known([op.old, op.by], allShown, "a note");
		case "promote":
			return known([op.id], shown.candidates, "a candidate");
		case "split":
			return known([op.id], shown.long, "a long note");
		default:
			return undefined;
	}
}

/** Coerces `"M4"`, `"m4"`, `"#4"` or `"4"` to integer `4` so model replies matching `memoryLabel` in the prompt validate cleanly. */
function normalizeId(value: unknown): unknown {
	if (typeof value === "number") return value;
	if (typeof value === "string") {
		const trimmed = value.trim();
		const stripped = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
		return parseMemoryId(stripped) ?? value;
	}
	return value;
}

/** Coerces `["foo", "bar"]` → `"foo bar"` and drops `null` on optional keywords. */
function normalizeKeywords(value: unknown): unknown {
	if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
		return value
			.map((entry) => entry.trim())
			.filter(Boolean)
			.join(" ");
	}
	return value;
}

/** Strips `null` optional fields and normalizes enum casing, `M<id>` strings and `string[]` keywords before strict TypeBox validation. */
function normalizeRawOp(raw: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(raw)) {
		if (val === null && (key === "keywords" || key === "kind")) continue;
		out[key] = val;
	}
	if (typeof out.op === "string") out.op = out.op.trim().toLowerCase();
	if (typeof out.scope === "string") out.scope = out.scope.trim().toLowerCase();
	if (typeof out.kind === "string") out.kind = out.kind.trim().toLowerCase();
	if ("id" in out) out.id = normalizeId(out.id);
	if ("old" in out) out.old = normalizeId(out.old);
	if ("by" in out) out.by = normalizeId(out.by);
	if (Array.isArray(out.targets)) out.targets = out.targets.map(normalizeId);
	if ("keywords" in out) out.keywords = normalizeKeywords(out.keywords);
	if (Array.isArray(out.parts)) {
		out.parts = out.parts.map((part) => {
			if (typeof part !== "object" || part === null || Array.isArray(part)) return part;
			const nextPart: Record<string, unknown> = {};
			for (const [pk, pv] of Object.entries(part as Record<string, unknown>)) {
				if (pv === null && (pk === "keywords" || pk === "kind")) continue;
				if (pk === "keywords") nextPart[pk] = normalizeKeywords(pv);
				else if (pk === "kind" && typeof pv === "string") nextPart[pk] = pv.trim().toLowerCase();
				else nextPart[pk] = pv;
			}
			return nextPart;
		});
	}
	return out;
}

/** What a reply asked for: the ops to apply, and a line for each op refused (an op that does not validate must not hold back the others). */
export interface DbReply {
	ops: DbOp[];
	refused: string[];
}

/** A reply's valid ops and the problems of the rest; an Error when the reply is no envelope, names too many ops, or has no valid op left to apply. `noop` ops are dropped. */
export function parseDbReply(text: string, shown: ShownNotes, maxOps = MAX_DB_OPS): DbReply {
	let value: unknown;
	try {
		value = replyObject(text);
	} catch (error) {
		throw new Error(`the reply is not JSON (${errorMessage(error)})`, { cause: error });
	}
	if (Array.isArray(value)) value = { ops: value };
	if (!Value.Check(ReplyEnvelopeSchema, value)) {
		const problems = [...Value.Errors(ReplyEnvelopeSchema, value)]
			.slice(0, 5)
			.map((error) => `${error.instancePath || "/"} ${error.message}`);
		throw new Error(`the reply is not {"ops": [...]} of valid ops: ${problems.join("; ")}`);
	}
	const allShown = new Set([...shown.notes, ...shown.candidates, ...shown.long]);
	const schemaProblems: string[] = [];
	const checkProblems: string[] = [];
	const ops: DbOp[] = [];
	const retiring = new Set<number>();
	for (const [index, rawItem] of value.ops.entries()) {
		if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
			schemaProblems.push(`/ops/${index} must be object`);
			continue;
		}
		const item = normalizeRawOp(rawItem as Record<string, unknown>);
		const name = item.op;
		if (name === "noop") continue;
		if (typeof name !== "string" || !Object.hasOwn(DB_OP_SCHEMAS, name)) {
			schemaProblems.push(
				`/ops/${index}/op must be one of ${DB_OP_NAMES} (got ${JSON.stringify(name) ?? "undefined"})`,
			);
			continue;
		}
		const schema = DB_OP_SCHEMAS[name as keyof typeof DB_OP_SCHEMAS];
		if (!Value.Check(schema, item)) {
			const first = [...Value.Errors(schema, item)][0];
			schemaProblems.push(`/ops/${index} (${name})${first?.instancePath ?? ""} ${first?.message ?? "is invalid"}`);
			continue;
		}
		const op: DbOp = item;
		const problem = checkOp(op, shown, allShown, retiring);
		if (problem) {
			checkProblems.push(`op ${index + 1} (${op.op}): ${problem}`);
			continue;
		}
		for (const id of retiredBy(op)) retiring.add(id);
		ops.push(op);
	}
	const schemaText = `the reply is not {"ops": [...]} of valid ops: ${schemaProblems.slice(0, 5).join("; ")}`;
	if (ops.length === 0 && (schemaProblems.length > 0 || checkProblems.length > 0))
		throw new Error(checkProblems.length === 0 ? schemaText : [...schemaProblems, ...checkProblems].join("; "));
	if (ops.length > maxOps) throw new Error(`the reply has ${ops.length} ops, over the ${maxOps} allowed`);
	return { ops, refused: [...schemaProblems, ...checkProblems] };
}

/** A reply's ops, or an Error naming every problem; a reply with some valid ops drops the invalid ones. */
export const parseDbOps = (text: string, shown: ShownNotes, maxOps = MAX_DB_OPS): DbOp[] =>
	parseDbReply(text, shown, maxOps).ops;
