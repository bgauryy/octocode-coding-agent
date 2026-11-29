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
const ToolSetsSchema = Type.Object(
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
const GeneralDefaultsSchema = Type.Object(
	{
		catalog: Names,
		mcpDefer: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
	},
	{ additionalProperties: false },
);

const Roles = Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true });

/**
 * One agent's entry. `enabled: false` removes the agent from the roles a coordinator may start. The other fields are what
 * a bundled role's front matter and the default MCP config used to author: they are read for a bundled agent only, a
 * custom profile file keeps its own.
 * - `tools`, `excludeTools`: the profile's tool selection (names, or `+name` and `-name` entries on the defaults).
 * - `model`, `thinking`: a tier (`small`, `medium`, `large`) or a model, and its thinking level.
 * - `skills.list`: the skills its `skill` tool lists (`[]` lists none); `skills.preload`: skills inlined in its role prompt.
 * - `mcp.servers`: servers it runs with their default tools, or `mcp.tools`: MCP tool names, patterns or server names it
 *   gains (one of the two); `mcp.defer`: the MCP tool roles it defers.
 */
const AgentEntrySchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		tools: Type.Optional(Names),
		excludeTools: Type.Optional(Names),
		model: Type.Optional(Type.String({ minLength: 1 })),
		thinking: Type.Optional(Type.String({ pattern: "^(off|minimal|low|medium|high|xhigh|max)$" })),
		skills: Type.Optional(
			Type.Object({ list: Type.Optional(Names), preload: Type.Optional(Names) }, { additionalProperties: false }),
		),
		mcp: Type.Optional(
			Type.Object(
				{ servers: Type.Optional(Names), tools: Type.Optional(Names), defer: Type.Optional(Roles) },
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

export type AgentEntry = Static<typeof AgentEntrySchema>;

/** One scope's harness document. */
const HarnessDocumentSchema = Type.Object(
	{
		version: Type.Literal(1),
		toolSets: ToolSetsSchema,
		general: GeneralDefaultsSchema,
		agents: Type.Record(Type.String({ minLength: 1 }), AgentEntrySchema),
	},
	{ additionalProperties: false },
);

export type HarnessDocument = Static<typeof HarnessDocumentSchema>;

/**
 * A workspace or global document: only the fields that scope overrides. Unknown keys are refused, so a document can
 * never carry approval, trust or review state (those live in the permission and review stores).
 */
const HarnessScopeDocumentSchema = Type.Object(
	{
		version: Type.Literal(1),
		toolSets: Type.Optional(Type.Partial(ToolSetsSchema, { additionalProperties: false })),
		general: Type.Optional(Type.Partial(GeneralDefaultsSchema, { additionalProperties: false })),
		agents: Type.Optional(Type.Record(Type.String({ minLength: 1 }), AgentEntrySchema)),
	},
	{ additionalProperties: false },
);

export type HarnessScopeDocument = Static<typeof HarnessScopeDocumentSchema>;

/** Check one scope's document; a malformed one throws an error naming every bad path. */
export function parseHarnessScopeDocument(value: unknown, source: string): HarnessScopeDocument {
	if (Value.Check(HarnessScopeDocumentSchema, value)) return value;
	const problems = [...Value.Errors(HarnessScopeDocumentSchema, value)].map(
		(error) => `${error.instancePath || "/"}: ${error.message}`,
	);
	throw new Error(`Invalid harness configuration (${source}): ${problems.join("; ")}`);
}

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
