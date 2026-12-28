import { StringEnum } from "@octocodeai/octocode-ai";
import { ITEM_TYPES } from "@octocodeai/octocode-contracts/backlogs";
import { STATES } from "@octocodeai/octocode-contracts/snapshot";
import { type TSchema, Type } from "typebox";
import { PRIORITIES } from "./store.ts";
import { undeclaredEntityFields, linksField } from "./tool-schema.ts";
import { undeclaredListFields, listFields } from "./tool-list.ts";

/** The states `add` and `edit` set. `done` takes a completion, which is `backlog`'s `done`. */
const PLAN_STATES = ["backlog", "todo", "ongoing"] as const;

/** The sizes `add` and `edit` set: `standard` clears `quick`. */
const PLAN_SIZES = ["quick", "standard"] as const;

const text = (description: string) => ({ type: "string", description });
const list = (description: string) => ({ type: "array", items: { type: "string" }, description });

/** A list whose name says what it holds. */
const strings = { type: "array", items: { type: "string" } };

/** One step as declared: an object, so a strict provider can constrain it (a bare goal string is accepted too: `entryAccepted`). */
const STEP = {
	type: "object",
	required: ["goal"],
	additionalProperties: false,
	properties: {
		goal: { type: "string" },
		callbacks: {
			type: "object",
			additionalProperties: false,
			properties: { before: strings, after: strings },
		},
	},
};

/**
 * The fields of one item as `add` and `edit` write them. They exist only inside an `items` entry, so each has one
 * meaning and `list` filters by fields of its own (`listFields`). Plain schema objects: `Type.Optional` inside a
 * nested object leaks its `~optional` marker into the declaration.
 */
const ITEM = {
	id: text("for edit"),
	version: { type: "integer", description: "edit: guard" },
	title: text("one line"),
	goal: text("checkable; add needs it"),
	why: text("add needs it"),
	type: { type: "string", enum: [...ITEM_TYPES], description: "default feature" },
	parentId: {
		anyOf: [{ type: "string" }, { type: "null" }],
		description: "epic id or title; null clears",
	},
	dependsOn: list("ids or titles; [] clears"),
	paths: list("files"),
	evidence: list("path:line, command"),
	plan: text("how"),
	priority: { type: "string", enum: [...PRIORITIES], description: "p0 urgent, p1 blocks release, default p2" },
	tags: strings,
	from: text('origin id; "" clears'),
	links: linksField,
	state: {
		type: "string",
		enum: [...PLAN_STATES],
		description: "default backlog",
	},
	note: text("reopen needs one"),
	size: { type: "string", enum: [...PLAN_SIZES], description: "quick: no claim" },
	steps: {
		type: "array",
		items: STEP,
		description: "edit appends",
	},
	// The fields quick work needs; `completionInput` checks them and takes the rest of `backlog`'s completion too.
	completion: {
		type: "object",
		properties: { summary: { type: "string" }, verification: { type: "string" }, files: strings },
		additionalProperties: false,
		description: "add as done",
	},
};

/** The item fields by name, for a call that writes one beside `items` or sends one as a list filter. */
export const ITEM_FIELDS: readonly string[] = Object.keys(ITEM);
/** The fields an entry may carry by operation: an `add` entry has no `id` or `version`. */
export const ADD_ENTRY_FIELDS: readonly string[] = ITEM_FIELDS.filter((key) => key !== "id" && key !== "version");
export const EDIT_ENTRY_FIELDS: readonly string[] = [
	"id",
	"version",
	...ADD_ENTRY_FIELDS.filter((key) => key !== "completion"),
];
/** Fields `backlog` owns, with the operation that takes each: an entry that sends one is told where it goes. */
export const WORK_FIELDS: Record<string, string> = { completion: "done", close: "close" };

export const PLAN_OPS = ["add", "edit", "list", "stat"] as const;

/**
 * The declaration of `backlogPlan`: `add` and `edit` write the entries of `items`, each typed, so the model has a
 * contract for every item and a provider's strict tool mode can constrain it; every other field is a `list` or `stat` filter.
 */
export function planParameters(ops: string) {
	return Type.Object(
		{
			op: StringEnum(PLAN_OPS, { description: ops }),
			items: Type.Optional(
				Type.Array(
					Type.Unsafe<Record<string, unknown>>({ type: "object", properties: ITEM, additionalProperties: false }),
					{ description: "applied one by one" },
				),
			),
			...listFields,
		},
		{ additionalProperties: false },
	);
}

/**
 * What a call may carry beyond the declaration: the undeclared list filters, and any other field, which the tool
 * answers by name (an item field written beside `items` belongs in an entry). Entries are plain objects here: each is
 * checked on its own against `entryAccepted`, so a bad one is refused on its row and the rest still run.
 */
export function planAccepted(parameters: ReturnType<typeof planParameters>) {
	return Type.Object(
		{
			...parameters.properties,
			items: Type.Optional(Type.Unsafe<Array<Record<string, unknown>>>({ type: "array", items: { type: "object" } })),
			...undeclaredListFields,
		},
		{ additionalProperties: true },
	);
}

/**
 * What one entry may carry: the declared fields, the older link forms (`undeclaredEntityFields`), a `state`
 * of done and the fields of finishing and closing, which the tool answers itself: an `add` takes a completion, the rest
 * is refused with the `backlog` operation to use.
 */
export const entryAccepted = Type.Object(
	{
		...Object.fromEntries(
			Object.entries(ITEM).map(([key, schema]): [string, TSchema] => [key, Type.Optional(Type.Unsafe(schema))]),
		),
		state: Type.Optional(StringEnum(STATES)),
		steps: Type.Optional(
			Type.Unsafe({ type: "array", items: { anyOf: [{ type: "string" }, STEP] }, description: ITEM.steps.description }),
		),
		// Any text: the tool names the item types in its own refusal.
		type: Type.Optional(Type.String()),
		links: undeclaredEntityFields.links,
		version: undeclaredEntityFields.version,
		completion: Type.Optional(Type.Unsafe<unknown>({})),
		close: Type.Optional(Type.Unsafe<unknown>({})),
	},
	{ additionalProperties: false },
);

/**
 * An entry as models send it, read as meant: `parent` is `parentId`, and a priority is `0..3` or `P0..P3` for `p0..p3`.
 * Run before any field is checked, so one call carries every correction. Anything else is left for the checks to refuse.
 */
export function normalizeEntry<T extends Record<string, unknown>>(entry: T): T {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
	const { parent, touchingPaths, ...rest } = entry as Record<string, unknown>;
	const out: Record<string, unknown> = rest;
	// `touchingPaths` is the field name of a plan's file list in other tools: it is `paths` here.
	if (touchingPaths !== undefined) {
		if (rest.paths !== undefined && JSON.stringify(rest.paths) !== JSON.stringify(touchingPaths))
			throw new Error("touchingPaths and paths differ. Send paths only.");
		out.paths = touchingPaths;
	}
	if (parent !== undefined) {
		if (rest.parentId !== undefined && rest.parentId !== parent)
			throw new Error("parent and parentId differ. Send parentId only.");
		out.parentId = parent;
	}
	const { priority } = out;
	if (typeof priority === "number") {
		if (Number.isInteger(priority) && priority >= 0 && priority < PRIORITIES.length)
			out.priority = PRIORITIES[priority];
	} else if (typeof priority === "string" && /^P[0-3]$/.test(priority)) out.priority = priority.toLowerCase();
	return out as T;
}
