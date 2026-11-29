/**
 * The harness document: the tool sets, general defaults and agent switches of one scope. The built-in scope is
 * `native/harness.json`, validated on first use. Lives in `shared/` because the subagent launch reads it and the
 * resolved view (`harness-config/`) builds on the launch.
 */
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import data from "../native/harness.json" with { type: "json" };

const Names = Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true });

/** The named tool sets every child launch is built from (`subagents/core-tools.ts`). */
export const ToolSetsSchema = Type.Object(
	{
		core: Names,
		shell: Names,
		leanFloor: Names,
		defaultChild: Names,
		mcpAccess: Names,
	},
	{ additionalProperties: false },
);

/** What a child started without a role gets where a role's front matter would decide. */
export const GeneralDefaultsSchema = Type.Object(
	{
		catalog: Names,
		mcpDefer: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
	},
	{ additionalProperties: false },
);

/** One agent's entry. `enabled: false` removes the agent from the roles a coordinator may start. */
export const AgentEntrySchema = Type.Object(
	{ enabled: Type.Optional(Type.Boolean()) },
	{ additionalProperties: false },
);

/** One scope's harness document. */
export const HarnessDocumentSchema = Type.Object(
	{
		version: Type.Literal(1),
		toolSets: ToolSetsSchema,
		general: GeneralDefaultsSchema,
		agents: Type.Record(Type.String({ minLength: 1 }), AgentEntrySchema),
	},
	{ additionalProperties: false },
);

export type HarnessDocument = Static<typeof HarnessDocumentSchema>;

/** Check a harness document against its schema; a malformed one throws an error naming every bad path. */
export function parseHarnessDocument(value: unknown, source: string): HarnessDocument {
	if (Value.Check(HarnessDocumentSchema, value)) return value;
	const problems = [...Value.Errors(HarnessDocumentSchema, value)].map(
		(error) => `${error.instancePath || "/"}: ${error.message}`,
	);
	throw new Error(`Invalid harness configuration (${source}): ${problems.join("; ")}`);
}

let builtin: HarnessDocument | undefined;

/** The built-in scope (`native/harness.json`), validated on first use. */
export function builtinHarness(): HarnessDocument {
	builtin ??= parseHarnessDocument(data, "native/harness.json");
	return builtin;
}

/** Whether the built-in scope lets an agent start: `agents.<id>.enabled` in `native/harness.json`, true when unset. */
export function agentEnabled(id: string, document: HarnessDocument = builtinHarness()): boolean {
	return !Object.hasOwn(document.agents, id) || document.agents[id].enabled !== false;
}
