import { Type, type Static } from "typebox";
import { StringEnum } from "./schema.ts";

/** Settings written as text. */
export const CONFIG_TEXT_SETTING_KEYS = ["defaultProvider", "defaultModel"] as const;
export const ConfigTextSettingKeySchema = StringEnum(CONFIG_TEXT_SETTING_KEYS);
/** Every setting the page lists, in row order. */
export const CONFIG_SETTING_KEYS = [...CONFIG_TEXT_SETTING_KEYS, "requestsPerMinute"] as const;
export const ConfigSettingKeySchema = StringEnum(CONFIG_SETTING_KEYS);
export type ConfigSettingKey = Static<typeof ConfigSettingKeySchema>;
/** The largest `requestsPerMinute` a write accepts. */
export const REQUESTS_PER_MINUTE_MAX = 1_000_000;
export const CONFIG_SETTING_SCOPES = ["global", "workspace"] as const;
export const ConfigSettingScopeSchema = StringEnum(CONFIG_SETTING_SCOPES);
export type ConfigSettingScope = Static<typeof ConfigSettingScopeSchema>;

const ValueSchema = Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });
const Target = { scope: ConfigSettingScopeSchema, repoId: Type.Optional(Type.String({ pattern: "^[\\w.-]{1,128}$" })) };

/** A single-field write, or a startup provider/model pair replaced or cleared atomically. */
export const ConfigSettingCommandSchema = Type.Union([
	Type.Object(
		{ key: ConfigTextSettingKeySchema, value: Type.Union([ValueSchema, Type.Null()]), ...Target },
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
]);
export type ConfigSettingCommand = Static<typeof ConfigSettingCommandSchema>;
