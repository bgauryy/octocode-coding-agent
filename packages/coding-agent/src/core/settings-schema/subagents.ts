import { StringEnum } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { SETTINGS_DEFAULTS } from "../settings-defaults.ts";

const SUBAGENT_ENGINES = ["auto", "process"] as const;

/**
 * The `subagents` settings: execution engine, pooled slot limit, the opt-in `maxChildren` limit (off when absent, whose
 * reader is `spawnRefusal` in `octocode/subagents/spawn-limits.ts`), and coordination wakes.
 */
export const SubagentSettingsSchema = Type.Object(
	{
		engine: Type.Optional(
			StringEnum(SUBAGENT_ENGINES, {
				description:
					"Where subagents run: `auto` runs each child's real session (any profile, hooks, permission mode, MCP servers and model) in the Rust runtime, and runs browser, desktop and scripted-CLI children in their own RPC processes; a missing Rust build (`yarn build:rust`) is an error for the children the runtime would run. `process` runs every child in its own RPC process. Overridden by `OCTOCODE_SUBAGENT_ENGINE`.",
				default: SETTINGS_DEFAULTS.subagents.engine,
			}),
		),
		maxPool: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 256,
				description:
					"The one limit of subagents run by the Rust runtime: how many may run concurrently in one session (the runtime is started with this number); calls past it wait for a slot. Overridden by `OCTOCODE_MAX_POOL_SUBAGENTS`.",
				default: SETTINGS_DEFAULTS.subagents.maxPool,
			}),
		),
		models: Type.Optional(
			Type.Object(
				{
					small: Type.Optional(Type.String({ minLength: 1 })),
					medium: Type.Optional(Type.String({ minLength: 1 })),
					large: Type.Optional(Type.String({ minLength: 1 })),
				},
				{
					description:
						'Model for the `small`, `medium` and `large` subagent purposes, each `provider/model` with an optional `:level` thinking suffix, e.g. { "small": "openai/gpt-5-mini:low" }. Used by every profile or task that names the purpose, before the automatic choice; a call\'s own `model` still wins. A model that is not available, cannot run a task or sits on a provider that refused its credential is skipped for the automatic choice, and the route says why. Read from the global settings file; a project file cannot set it.',
					additionalProperties: false,
				},
			),
		),
		maxChildren: Type.Optional(
			Type.Integer({
				minimum: 1,
				description:
					"Subagents one session may start; a resume of a child it started is no new one. Past it a new spawn is refused with the total; what runs keeps running. You are told the first time it refuses, once per session for each value.",
			}),
		),
		queuedStarts: Type.Optional(
			Type.Boolean({
				description:
					"Let a background `agent` task wait for prerequisites instead of being refused: its `after` list (backlog items `B<n>`, children `agent:<name>`) and the open `dependsOn` of its item. A queued child holds no slot, reservation or item claim; it starts when the last prerequisite ends well, and is held (the coordinator is told) when one fails. Off: such a task is refused as before.",
				default: true,
			}),
		),
		peerOverlapWake: Type.Optional(
			Type.Boolean({
				description:
					"Wake the holder of an ongoing item, or of a reservation, when another agent claims an item (or edits its paths) that overlaps its paths, once per pair. Off: the holder hears of it with its next turn instead.",
				default: SETTINGS_DEFAULTS.subagents.peerOverlapWake,
			}),
		),
	},
	{
		description: "Limits on the subagents a session starts, and how they are checked on.",
		additionalProperties: false,
	},
);
