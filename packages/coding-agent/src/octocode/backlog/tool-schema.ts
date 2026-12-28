import { type TSchema, Type } from "typebox";
import { StringEnum, validateToolArguments } from "@octocodeai/octocode-ai";
import { CloseInputSchema, type EntityInput } from "@octocodeai/octocode-contracts/backlogs";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { BacklogError, parseRef } from "./item.ts";

/**
 * The `close` parameter, rebuilt as a plain object: spreading the contract schema into `Type.Optional` leaked its
 * `~optional` marker into the declaration.
 */
export const closeField = Type.Object(
	{ ...CloseInputSchema.properties, of: Type.Optional(Type.String()) },
	{
		additionalProperties: false,
		description: "close: why",
	},
);

/**
 * A link as the model may write it: `target` is a path, URL or item id;
 * `resource` names a session, message, report, memory or artifact. Exactly one is given (`linkInput`). A strict-mode
 * provider sends the unused one as null.
 */
export interface LinkArgument {
	relation: NonNullable<EntityInput["links"]>[number]["relation"];
	target?: string | null;
	resource?: Record<string, unknown> | null;
}

/**
 * Every nested shape the model sees is typed with closed objects, so it sees the exact keys and a provider's strict
 * tool mode can constrain them. The store still validates each field against the strict `EntityFieldsSchema` (which
 * names the failing path).
 *
 * `version` is the version the caller read (`get` and the index show it), refused when the item changed since. It is
 * declared on both work calls and `backlogPlan` entries. Also accepted beyond the declaration
 * (`undeclaredEntityFields`): the stored form of `completion`, and strict-provider nulls for the unused
 * one of `target` and `resource`.
 */

/** The link relations and the resources a link may name besides a path, URL or item. */
const LINK_RELATIONS = ["related", "derived_from", "evidence", "output"];
const LINK_RESOURCES = ["sessions", "messages", "reports", "memories", "artifacts"];

/**
 * `links` as a `backlogPlan` entry declares it: `target` is a path, URL or item id, `resource` a stored record. A
 * plain schema object, like the other entry fields (`plan-schema.ts`).
 */
export const linksField = {
	type: "array",
	items: {
		type: "object",
		required: ["relation"],
		properties: {
			relation: { type: "string", enum: LINK_RELATIONS },
			target: { type: "string", description: "path, URL or item id" },
			resource: {
				type: "object",
				required: ["resource", "namespace", "id"],
				properties: {
					resource: { type: "string", enum: LINK_RESOURCES },
					namespace: { type: "string" },
					id: { type: "string" },
				},
				additionalProperties: false,
				description: "or target",
			},
		},
		additionalProperties: false,
	},
	description: "replaces the current ones",
};

const AcceptedLinkField = Type.Unsafe<LinkArgument[]>({
	type: "array",
	items: {
		type: "object",
		required: ["relation"],
		properties: {
			relation: { type: "string", enum: LINK_RELATIONS },
			// Strict providers may send null for the unused alternative.
			target: { type: ["string", "null"] },
			resource: { type: ["object", "null"] },
		},
		additionalProperties: false,
	},
});

/** Read controls shared by coordinator and child declarations, including every field returned in a Next call. */
export const backlogReadFields = {
	limit: Type.Optional(Type.Integer({ description: "get: notes/page" })),
	offset: Type.Optional(Type.Integer({ description: "get: page start" })),
	changes: Type.Optional(Type.Boolean({ description: "get: changes" })),
};

/** A work write's optimistic version, from the item or step being changed. */
export const backlogVersionField = Type.Optional(Type.Integer({ description: "seen version" }));

const stepCallback = (description: string) =>
	Type.Optional(
		Type.Object(
			{ phase: StringEnum(["before", "after"]), index: Type.Integer() },
			{ additionalProperties: false, description },
		),
	);

export const stepFields = {
	stage: Type.Optional(StringEnum(["start", "done"], { description: "step: start or done" })),
	callback: stepCallback("step: ack"),
};

/**
 * What a child declares on `backlog`: only what it may do on its coordinator's item (read it, note progress, finish a
 * step). The tool still accepts the rest, so the store's refusal names the coordinator instead of a schema error.
 */
export const childBacklogParameters = (ops: string) =>
	Type.Object(
		{
			op: StringEnum(["get", "note", "step"], { description: ops }),
			id: Type.Optional(Type.String({ description: "get: B12/T12; step: T12" })),
			note: Type.Optional(Type.String({ description: "step: evidence" })),
			...stepFields,
			// The rule the main session's guidelines carry; a child's guidelines have room for one line only.
			callback: stepCallback(
				"step: ack a before/after prompt {phase,index} with note + version; get T<n> recovers the next prompt; unfinished callbacks block completion",
			),
			...backlogReadFields,
			version: backlogVersionField,
		},
		{ additionalProperties: false },
	);

/**
 * What a call may carry beyond the declaration: `links` with strict-provider nulls, `version` as an integer, and `completion` in either shape,
 * which `completionInput` checks so a missing key is named in plain words instead of a schema path.
 */
export const undeclaredEntityFields = {
	links: Type.Optional(AcceptedLinkField),
	version: Type.Optional(Type.Integer()),
	completion: Type.Optional(Type.Unsafe<Record<string, unknown>>({ type: "object" })),
};

/**
 * The completion as the model writes it: one sentence of verification and a list of paths (`completionInput` maps it to
 * the stored shape). `lesson`, `replaces` and `operationKey` are rare: accepted (`undeclaredEntityFields.completion`),
 * not declared.
 */
export function completionField(description: string) {
	return Type.Optional(
		Type.Unsafe<Record<string, unknown>>({
			type: "object",
			required: ["summary", "verification"],
			properties: {
				summary: { type: "string" },
				verification: { type: "string" },
				files: { type: "array", items: { type: "string" } },
				// The refusals name what a receipt may be (`receipt-citation.ts`), so it is not repeated here.
				receipt: { type: "string" },
			},
			additionalProperties: false,
			description,
		}),
	);
}

/** One `items` entry checked as a call's arguments are (names, types, enums) against `schema`, so a bad entry is refused on its own row. */
export function checkedEntry(schema: TSchema, entry: Record<string, unknown>): Record<string, unknown> {
	let checked: Record<string, unknown>;
	try {
		checked = validateToolArguments(
			{ name: "backlogPlan", description: "", parameters: schema },
			{ type: "toolCall", id: "items", name: "backlogPlan", arguments: entry as never },
		);
	} catch (error) {
		// One row per entry: the failing fields ("  - priority: expected one of …"), not the arguments echoed back.
		const issues = errorMessage(error)
			.split("\n")
			.filter((line) => line.startsWith("  - "))
			.map((line) => line.slice(4));
		throw new Error(issues.length > 0 ? issues.join("; ") : errorMessage(error), { cause: error });
	}
	return checked;
}

/**
 * Links as stored: `target` is a URL (`external`), an item id (`B12`) or a repository-relative path;
 * `resource` is a stored reference. Each link has exactly one of the two. The store validates the result.
 */
export function linkInput(links: readonly LinkArgument[], repo: string): EntityInput["links"] {
	return links.map(({ relation, target, resource }, index) => {
		const given = [target, resource].filter((value) => value !== undefined && value !== null);
		if (given.length !== 1)
			throw new BacklogError(
				`links[${index}] needs exactly one of target (a repository path, URL or item id) or resource (a session, message, report, memory or artifact); it has ${given.length === 0 ? "neither" : "both"}.`,
			);
		const ref = given[0];
		if (typeof ref !== "string") return { relation, target: ref as never };
		const text = ref.trim();
		if (/^https?:\/\//i.test(text)) return { relation, target: { resource: "external", url: text } };
		if (/^[bB#]\d{1,9}$/.test(text))
			return { relation, target: { resource: "backlogs", repositoryKey: repo, id: `B${parseRef(text)}` } };
		return { relation, target: { resource: "files", repositoryKey: repo, path: text.replace(/^\.\//, "") } };
	});
}
