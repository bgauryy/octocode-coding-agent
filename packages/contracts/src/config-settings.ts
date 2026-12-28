import { Type, type Static } from "typebox";
import { ApplicationThinkingLevelSchema } from "./application-model.ts";
import { StringEnum } from "./schema.ts";

/** Settings written as text. */
export const CONFIG_TEXT_SETTING_KEYS = ["defaultProvider", "defaultModel"] as const;
export const ConfigTextSettingKeySchema = StringEnum(CONFIG_TEXT_SETTING_KEYS);
/** Global-only subagent purpose model routes (`subagents.models.small|medium|large`). */
export const CONFIG_SUBAGENT_MODEL_KEYS = [
	"subagents.models.small",
	"subagents.models.medium",
	"subagents.models.large",
] as const;
export const ConfigSubagentModelKeySchema = StringEnum(CONFIG_SUBAGENT_MODEL_KEYS);
/** Every setting the page lists, in row order. */
export const CONFIG_SETTING_KEYS = [
	...CONFIG_TEXT_SETTING_KEYS,
	"defaultThinkingLevel",
	"contextBudget",
	"requestsPerMinute",
	"terminal.nextSteps",
	...CONFIG_SUBAGENT_MODEL_KEYS,
] as const;
export const ConfigSettingKeySchema = StringEnum(CONFIG_SETTING_KEYS);
export type ConfigSettingKey = Static<typeof ConfigSettingKeySchema>;
/** The largest `requestsPerMinute` a write accepts. */
export const REQUESTS_PER_MINUTE_MAX = 1_000_000;
/** Minimum working context budget in tokens (`settings-schema.ts`). */
export const CONTEXT_BUDGET_MIN = 8_192;
export const CONFIG_SETTING_SCOPES = ["global", "workspace"] as const;
export const ConfigSettingScopeSchema = StringEnum(CONFIG_SETTING_SCOPES);
export type ConfigSettingScope = Static<typeof ConfigSettingScopeSchema>;

const ValueSchema = Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });
const ContextBudgetValueSchema = Type.Union([Type.Integer({ minimum: CONTEXT_BUDGET_MIN }), Type.Literal("full")]);
const Target = { scope: ConfigSettingScopeSchema, repoId: Type.Optional(Type.String({ pattern: "^[\\w.-]{1,128}$" })) };

/** A single-field write, a per-model override, or a startup provider/model pair replaced or cleared atomically. */
export const ConfigSettingCommandSchema = Type.Union([
	Type.Object(
		{
			key: Type.Literal("terminal.nextSteps"),
			value: Type.Union([Type.Boolean(), Type.Null()]),
			...Target,
			scope: Type.Literal("global"),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{ key: ConfigTextSettingKeySchema, value: Type.Union([ValueSchema, Type.Null()]), ...Target },
		{ additionalProperties: false },
	),
	Type.Object(
		{ key: ConfigSubagentModelKeySchema, value: Type.Union([ValueSchema, Type.Null()]), ...Target },
		{ additionalProperties: false },
	),
	Type.Object(
		{
			key: Type.Literal("defaultThinkingLevel"),
			value: Type.Union([ApplicationThinkingLevelSchema, Type.Null()]),
			...Target,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			key: Type.Literal("contextBudget"),
			value: Type.Union([ContextBudgetValueSchema, Type.Null()]),
			...Target,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			key: Type.Literal("requestsPerMinute"),
			/** Sends per minute to one provider: an integer of 0 or more, 0 for off; null removes the value. */
			value: Type.Union([Type.Integer({ minimum: 0, maximum: REQUESTS_PER_MINUTE_MAX }), Type.Null()]),
			...Target,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			key: Type.Literal("modelDefault"),
			value: Type.Union([
				Type.Object({ provider: ValueSchema, model: ValueSchema }, { additionalProperties: false }),
				Type.Null(),
			]),
			...Target,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			key: Type.Literal("modelThinkingLevel"),
			value: Type.Object(
				{ model: ValueSchema, level: Type.Union([ApplicationThinkingLevelSchema, Type.Null()]) },
				{ additionalProperties: false },
			),
			...Target,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			key: Type.Literal("modelContextBudget"),
			value: Type.Object(
				{ model: ValueSchema, budget: Type.Union([ContextBudgetValueSchema, Type.Null()]) },
				{ additionalProperties: false },
			),
			...Target,
		},
		{ additionalProperties: false },
	),
]);
export type ConfigSettingCommand = Static<typeof ConfigSettingCommandSchema>;

export const ModelOverrideEntrySchema = Type.Object(
	{
		model: ValueSchema,
		scope: ConfigSettingScopeSchema,
		thinkingLevel: Type.Optional(ApplicationThinkingLevelSchema),
		contextBudget: Type.Optional(ContextBudgetValueSchema),
	},
	{ additionalProperties: false },
);
export type ModelOverrideEntry = Static<typeof ModelOverrideEntrySchema>;
