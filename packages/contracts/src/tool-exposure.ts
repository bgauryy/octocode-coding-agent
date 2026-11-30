import { Type, type Static } from "typebox";
import { StringEnum } from "./schema.ts";

/**
 * The Tools panel of the configuration page: how much of each tool a session declares to the model, and the pin that
 * fixes it. `direct` is the full description and schema, `deferred` the description with thin parameters until the
 * tool is used (an MCP `onDemand` tool shows as `deferred` here), `hidden` not declared at all. Rows name configured servers, so only the launch capability reads them
 * (`DAEMON_ROUTES.configTools` is under `/api/admin/`).
 */

export const TOOL_EXPOSURE_STATES = ["direct", "deferred", "hidden"] as const;
export const ToolExposureStateSchema = StringEnum(TOOL_EXPOSURE_STATES);
export type ToolExposureState = Static<typeof ToolExposureStateSchema>;

/** What a pin can hold: the states plus `onDemand`, which an MCP tool pin may name and which shows as `deferred`. */
export const TOOL_PIN_STATES = ["direct", "deferred", "onDemand", "hidden"] as const;
export const ToolPinStateSchema = StringEnum(TOOL_PIN_STATES);
export type ToolPinState = Static<typeof ToolPinStateSchema>;

/** The native tools a pin can defer under every `mcpExposure` value; every other native tool is declared in full. */
export const NATIVE_PINNABLE_TOOLS = ["archive", "models", "backlogPlan", "configuration"] as const;

/**
 * Native tools deferred only under `mcpExposure: "usage"` or by a `nativeToolExposure` setting, never by `recent`. With
 * `NATIVE_PINNABLE_TOOLS` they are the one list of tools the coding agent can defer.
 */
export const NATIVE_USAGE_ONLY_TOOLS = ["memory", "notify", "codemode"] as const;

/**
 * Native tools a session leaves undeclared until first use (`onDemand`) when it would otherwise declare them deferred,
 * on a transport that adds declarations after the cached prefix. A `nativeToolExposure` pin opts a tool out. Shows as
 * `deferred` on the Tools panel. `web` is core, never deferred or pinned: a model asked for live content without naming
 * a tool fetches it through the shell instead of calling an undeclared or thin `web`.
 */
export const NATIVE_ON_DEMAND_TOOLS = ["archive", "models", "configuration"] as const;

/**
 * How a native tool's schema is declared. Every tool is listed by name and description in every session; the tier moves
 * only the schema. `core` tools are always declared in full and never demoted. `common` tools are thin (description and
 * field names) until their role's use promotes them to full, and are listed by name and description only (`demoted`)
 * once their role's sessions stop using them. A registration of a new native tool must name its tier here: a test fails
 * for a native tool that has none.
 */
export const TOOL_TIERS = ["core", "common"] as const;
export type ToolTier = (typeof TOOL_TIERS)[number];

/** The tier of every native tool; MCP tools are `common` unless the user's server configuration says otherwise. */
export const NATIVE_TOOL_TIERS: Readonly<Record<string, ToolTier>> = {
	agent: "core",
	askUser: "core",
	backlog: "core",
	bash: "core",
	compact: "core",
	coordinate: "core",
	file: "core",
	mcp: "core",
	sendMessage: "core",
	skill: "core",
	wait: "core",
	web: "core",
	archive: "common",
	backlogPlan: "common",
	codemode: "common",
	configuration: "common",
	memory: "common",
	models: "common",
	notify: "common",
	render: "common",
};

/**
 * What decided a tool's state: its own pin, a `toolExposure` pattern, its server's `exposure`, use in the last 24 hours
 * (`mcpExposure: "recent"`), the promotion snapshot (`"usage"`, with the reason in the row's `audit`), `demoted` (the snapshot lists it by name and description only), another value of
 * that setting, nothing (`default`), or `core` for a native tool that is never deferred.
 */
export const TOOL_DECIDED_BY = [
	"pin",
	"pattern",
	"server",
	"recent",
	"usage",
	"demoted",
	"setting",
	"default",
	"core",
] as const;

/**
 * Why `mcpExposure: "usage"` left a tool as it is: `promoted`, a tool the configuration leaves on demand that the
 * snapshot declares (thin) from the session's start; `unused`, deferred with no use in the kept days.
 */
export const TOOL_AUDIT_REASONS = ["promoted", "unused"] as const;

/**
 * What the usage record (`tool-usage.json`, the kept 7 days of the session's role group) says of one tool: sessions
 * that declared, called (`called`, every call counts once per session), used it, calls refused by the deferred schema,
 * the share of declaring sessions that used it (`rate`), the last day (UTC) it was used, and the bytes its deferral
 * saves per request (full declaration minus thin; 0 while declared in full; absent when the declaration is unknown).
 */
export const ToolAuditSchema = Type.Object(
	{
		declared: Type.Integer({ minimum: 0 }),
		called: Type.Integer({ minimum: 0 }),
		used: Type.Integer({ minimum: 0 }),
		refused: Type.Integer({ minimum: 0 }),
		rate: Type.Number({ minimum: 0, maximum: 1 }),
		lastUsed: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
		bytesSaved: Type.Optional(Type.Integer({ minimum: 0 })),
		reason: Type.Optional(StringEnum(TOOL_AUDIT_REASONS)),
	},
	{ additionalProperties: false },
);
export type ToolAudit = Static<typeof ToolAuditSchema>;

/** A server or tool name the page can send back: no control characters, bounded. */
const ToolNameSchema = Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });

export const ToolExposureRowSchema = Type.Object(
	{
		name: ToolNameSchema,
		/** The pin saved for this tool, in the configuration a new session reads. */
		pin: Type.Optional(ToolPinStateSchema),
		/** What the running session declares when the list is `live`; otherwise what the configuration says. */
		state: ToolExposureStateSchema,
		decidedBy: StringEnum(TOOL_DECIDED_BY),
		/** Present when the usage record is read: unused tools sort first. */
		audit: Type.Optional(ToolAuditSchema),
	},
	{ additionalProperties: false },
);
export type ToolExposureRow = Static<typeof ToolExposureRowSchema>;

export const ToolExposureGroupSchema = Type.Object(
	{
		kind: StringEnum(["native", "mcp"] as const),
		/** The MCP server's configured name; `native` for the native tools. */
		name: ToolNameSchema,
		tools: Type.Array(ToolExposureRowSchema, { maxItems: 2000 }),
		/** False when no pin can be saved for the group (a server a feature registered). */
		pinnable: Type.Boolean(),
		/** Why the group lists no tools or only some, in fixed words. */
		note: Type.Optional(Type.String({ maxLength: 300 })),
	},
	{ additionalProperties: false },
);
export type ToolExposureGroup = Static<typeof ToolExposureGroupSchema>;

/** `GET /api/admin/config/tools[?repoId=]`, and the reply to a pin. */
export const ToolExposureListSchema = Type.Object(
	{
		/** The `mcpExposure` setting that decides tools without a pin. */
		setting: Type.String({ minLength: 1, maxLength: 64 }),
		/** True when a running session answered: `state` is what that session declares. */
		live: Type.Boolean(),
		groups: Type.Array(ToolExposureGroupSchema, { maxItems: 500 }),
		/** Present when a workspace was chosen: whether its own files apply (a trusted folder). */
		workspace: Type.Optional(Type.Object({ trusted: Type.Boolean() }, { additionalProperties: false })),
		/** What the last pin did. */
		message: Type.Optional(Type.String({ maxLength: 500 })),
	},
	{ additionalProperties: false },
);
export type ToolExposureList = Static<typeof ToolExposureListSchema>;

const PinTargetProperties = {
	scope: StringEnum(["global", "workspace"] as const),
	repoId: Type.Optional(Type.String({ pattern: "^[\\w.-]{1,128}$" })),
};

/**
 * `POST /api/admin/config/tools`: pin one tool, or remove its pin with `pin: null`, in the global configuration or the
 * chosen workspace's (`repoId`, never a path; the folder must be trusted). An MCP pin names one tool exactly: `*` is
 * refused, so the page cannot write a pattern. The reply is the fresh `ToolExposureList`. Sessions that are running keep
 * what they declared.
 */
export const ToolPinCommandSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("mcp"),
			server: ToolNameSchema,
			tool: Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f*]+$" }),
			pin: Type.Union([ToolPinStateSchema, Type.Null()]),
			...PinTargetProperties,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("native"),
			// The panel lists the usage-only tools too, so a pin can fix them as well.
			tool: StringEnum([...NATIVE_PINNABLE_TOOLS, ...NATIVE_USAGE_ONLY_TOOLS]),
			pin: Type.Union([StringEnum(["direct", "deferred"] as const), Type.Null()]),
			...PinTargetProperties,
		},
		{ additionalProperties: false },
	),
]);
export type ToolPinCommand = Static<typeof ToolPinCommandSchema>;
