import { Type, type Static } from "typebox";
import { StringEnum } from "./schema.ts";

/**
 * The Harness panel of the configuration page: the switches `/harness` and `/settings` show, one row per harness,
 * MCP server, skill, hook, plugin and extension. Rows carry ids that may hold file paths, so only the launch capability
 * reads them (`DAEMON_ROUTES.configHarness` is under `/api/admin/`).
 */

/** The `/settings` id kinds the panel lists, in display order. */
export const HARNESS_ROW_KINDS = [
	"harness",
	"mcp",
	"skill",
	"hooks",
	"hook",
	"plugin",
	"installed",
	"extension",
	"agent",
] as const;
export const HarnessRowKindSchema = StringEnum(HARNESS_ROW_KINDS);
export type HarnessRowKind = Static<typeof HarnessRowKindSchema>;

/** Which file decides a row: the workspace's settings, the global ones, or nothing (the built-in default). */
export const HARNESS_SET_BY = ["workspace", "global", "default"] as const;

/** When a switch takes effect in a running session. */
export const HARNESS_APPLIES_WHEN = ["now", "reload", "next-session"] as const;

/** What an agent runs as: only the real main session is a `coordinator`; a child is a `specialist` or a `lean` one. */
export const AGENT_EXECUTIONS = ["coordinator", "specialist", "lean"] as const;

/**
 * One agent's effective definition as the host resolves it today (read-only): description, where it is defined, its
 * model route, the tools it ends up with and why, its skills and its MCP assignment.
 */
export const ResolvedAgentSpecSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 128 }),
		description: Type.String({ maxLength: 4096 }),
		/** The profile file, or `built-in` for `main` and `general`. */
		source: Type.String({ maxLength: 2048 }),
		execution: StringEnum(AGENT_EXECUTIONS),
		model: Type.Object(
			{
				/** `small`, `medium` or `large` when the route names a tier. */
				tier: Type.Optional(Type.String({ maxLength: 64 })),
				/** A model id or `provider/id` when the route names one. */
				model: Type.Optional(Type.String({ maxLength: 256 })),
				thinking: Type.Optional(Type.String({ maxLength: 32 })),
			},
			{ additionalProperties: false },
		),
		/** Effective tool names or `*` patterns, sorted, each with every list that supplies it. */
		tools: Type.Array(
			Type.Object(
				{
					name: Type.String({ maxLength: 256 }),
					provenance: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 }),
				},
				{ additionalProperties: false },
			),
			{ maxItems: 512 },
		),
		skills: Type.Object(
			{
				/** Skills its `skill` tool lists (the role's catalog, else every skill a child may use). */
				listed: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 1024 }),
				/** Skills inlined in its role prompt (a subagent-eligible subset of the role's `skills:`). */
				preload: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 1024 }),
				/** Skills left out because a subagent may not use them (`subagentMayUse`). */
				excludedCoordinatorOnly: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 1024 }),
				/** Where `listed` comes from (`profile catalog`, `GENERAL_CATALOG`, `every eligible skill`, `session`). */
				listedFrom: Type.String({ maxLength: 128 }),
				/** Where `preload` comes from (`profile skills`, `none`). */
				preloadFrom: Type.String({ maxLength: 128 }),
			},
			{ additionalProperties: false },
		),
		mcp: Type.Object(
			{
				servers: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 256 }),
				deferRoles: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 }),
				/** Where `servers` comes from (`profile mcpServers`, `MCP config agents.general`, `lean: none`, `session`). */
				serversFrom: Type.String({ maxLength: 128 }),
				/** Where `deferRoles` comes from (`profile mcpDefer`, `GENERAL_MCP_DEFER`, `none`). */
				deferFrom: Type.String({ maxLength: 128 }),
			},
			{ additionalProperties: false },
		),
		readOnly: Type.Boolean(),
		/** False when a harness document disables the agent (`agents.<id>.enabled`); absent means enabled. */
		enabled: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type ResolvedAgentSpec = Static<typeof ResolvedAgentSpecSchema>;

/** A switch id the page can send back: no control characters, bounded. */
export const HarnessIdSchema = Type.String({ minLength: 1, maxLength: 2048, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });

export const HarnessRowSchema = Type.Object(
	{
		/** The `/settings` id (`harness:claude`, `mcp:docs`, `skill:<path>`). */
		id: HarnessIdSchema,
		kind: HarnessRowKindSchema,
		label: Type.String({ maxLength: 512 }),
		/** Group, state and where it is defined, as `/harness` shows it. */
		detail: Type.Optional(Type.String({ maxLength: 1024 })),
		on: Type.Boolean(),
		/** What the row is in effect, in words, when `on` alone would say otherwise (an MCP server held back until approved); shown in place of on or off. */
		state: Type.Optional(Type.String({ maxLength: 512 })),
		setBy: StringEnum(HARNESS_SET_BY),
		/** Why the row cannot be switched (an always-on built-in). */
		locked: Type.Optional(Type.String({ maxLength: 512 })),
		appliesWhen: StringEnum(HARNESS_APPLIES_WHEN),
		/** What the row is, when its owner describes it (an agent's role). */
		description: Type.Optional(Type.String({ maxLength: 4096 })),
		/** An `agent` row's effective definition, as `octocode configuration get agent:<id>` resolves it; read-only. */
		agent: Type.Optional(ResolvedAgentSpecSchema),
	},
	{ additionalProperties: false },
);
export type HarnessRow = Static<typeof HarnessRowSchema>;

/** `GET /api/admin/config/harness[?repoId=]`, and the reply to a switch. */
export const HarnessListSchema = Type.Object(
	{
		rows: Type.Array(HarnessRowSchema, { maxItems: 5000 }),
		/** Present when a workspace was chosen: whether its own switches apply (a trusted folder). */
		workspace: Type.Optional(Type.Object({ trusted: Type.Boolean() }, { additionalProperties: false })),
		/** What the last switch did, in the words `/settings` prints. */
		message: Type.Optional(Type.String({ maxLength: 500 })),
	},
	{ additionalProperties: false },
);
export type HarnessList = Static<typeof HarnessListSchema>;

/**
 * `POST /api/admin/config/harness`: switch one row on or off in the global settings, or in the chosen workspace's
 * (`repoId`, never a path; the folder must be trusted). The reply is the fresh `HarnessList`.
 */
export const HarnessSwitchCommandSchema = Type.Object(
	{
		id: HarnessIdSchema,
		on: Type.Boolean(),
		scope: StringEnum(["global", "workspace"] as const),
		repoId: Type.Optional(Type.String({ pattern: "^[\\w.-]{1,128}$" })),
		/** An agent switch only: the document revision its preview showed; a file that changed since is refused. */
		baseRevision: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	},
	{ additionalProperties: false },
);
export type HarnessSwitchCommand = Static<typeof HarnessSwitchCommandSchema>;

/**
 * `GET /api/admin/config/harness/preview?id=&repoId=`: what switching a harness source on would bring, scanned now
 * by the host (the static scan `/harness` shows before a switch). Nothing is started or saved. `lines` is the host's
 * rendered text, worst item first; it is empty when the row has no source to scan (the switch then needs no preview).
 */
export const HarnessPreviewSchema = Type.Object(
	{
		id: HarnessIdSchema,
		label: Type.String({ maxLength: 512 }),
		/** Items the scan found (skills, MCP servers, hooks); 0 for an empty scan. */
		items: Type.Integer({ minimum: 0 }),
		lines: Type.Array(Type.String({ maxLength: 2048 }), { maxItems: 64 }),
		/** An agent preview only: the document revision to send back with the switch. */
		baseRevision: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	},
	{ additionalProperties: false },
);
export type HarnessPreview = Static<typeof HarnessPreviewSchema>;
