import { Type, type Static } from "typebox";

/** A setting value as `octocode-mcp config list --json` reports it: text, a switch, a number, a list of names, or nothing. */
const ResearchValueSchema = Type.Union([
	Type.String({ maxLength: 20_000 }),
	Type.Boolean(),
	Type.Number(),
	Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 500 }),
	Type.Null(),
]);

/**
 * One octocode-mcp research setting. `source` and `workspace` are the CLI's own words. A credential row never carries
 * its value: the daemon replaces `value` with null before the reply leaves it.
 */
export const ResearchSettingSchema = Type.Object({
	/** The dotted name; null for a setting that has only an environment variable. */
	setting: Type.Union([Type.String({ maxLength: 256 }), Type.Null()]),
	key: Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$", maxLength: 128 }),
	value: ResearchValueSchema,
	set: Type.Boolean(),
	source: Type.String({ maxLength: 64 }),
	path: Type.Union([Type.String({ maxLength: 4_096 }), Type.Null()]),
	default: ResearchValueSchema,
	workspace: Type.String({ maxLength: 64 }),
	credential: Type.Boolean(),
});
export type ResearchSetting = Static<typeof ResearchSettingSchema>;

export const ResearchConfigListSchema = Type.Object({
	settings: Type.Array(ResearchSettingSchema, { maxItems: 500 }),
	/** What the CLI warned about the files it read, in its words. */
	diagnostics: Type.Array(
		Type.Object({
			severity: Type.String({ maxLength: 32 }),
			message: Type.String({ maxLength: 2_000 }),
			source_path: Type.Optional(Type.Union([Type.String({ maxLength: 4_096 }), Type.Null()])),
		}),
		{ maxItems: 200 },
	),
});
export type ResearchConfigList = Static<typeof ResearchConfigListSchema>;

/** The longest value a write may carry; one line, no control characters. */
export const MAX_RESEARCH_VALUE_LENGTH = 4_096;

const KeySchema = Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$", maxLength: 128 });
const RepoSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 256 }));

/** Sets (adds or changes) or unsets one research setting in the user's `.env`. A credential's value travels only in `set`. */
export const ResearchConfigCommandSchema = Type.Union([
	Type.Object(
		{
			action: Type.Literal("set"),
			key: KeySchema,
			value: Type.String({
				minLength: 1,
				maxLength: MAX_RESEARCH_VALUE_LENGTH,
				pattern: "^[^\\u0000-\\u001f\\u007f]+$",
			}),
			repoId: RepoSchema,
		},
		{ additionalProperties: false },
	),
	Type.Object({ action: Type.Literal("unset"), key: KeySchema, repoId: RepoSchema }, { additionalProperties: false }),
]);
export type ResearchConfigCommand = Static<typeof ResearchConfigCommandSchema>;
