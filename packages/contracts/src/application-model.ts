import { Type, type Static } from "typebox";
import { u64 } from "./integer-bounds.ts";
import { StringEnum } from "./schema.ts";

/**
 * The session's model, thinking level, spend and quota as a client sees them, and the commands that change the model
 * and thinking level. Every field here is optional on the snapshot: an older host omits them and never advertises the
 * `setModel` or `setThinking` capability, so a client shows the controls only when the capability is present.
 */

/** The fields every application command carries. */
export const applicationCommandIdentity = {
	id: Type.String({ minLength: 1, maxLength: 128 }),
	sessionId: Type.String({ minLength: 1 }),
};

/** What a client may send; `setModel` and `setThinking` arrived with the model controls. */
export const ApplicationCapabilitySchema = Type.Union([
	Type.Literal("prompt"),
	Type.Literal("steer"),
	Type.Literal("followUp"),
	Type.Literal("abort"),
	Type.Literal("answer"),
	Type.Literal("setModel"),
	Type.Literal("setThinking"),
]);
export type ApplicationCapability = Static<typeof ApplicationCapabilitySchema>;

/** Every thinking level, lowest first; a model offers a subset of them (`ApplicationModel.thinkingLevels`). */
export const APPLICATION_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const ApplicationThinkingLevelSchema = StringEnum(APPLICATION_THINKING_LEVELS);
export type ApplicationThinkingLevel = Static<typeof ApplicationThinkingLevelSchema>;

/** `plan`: a subscription pays, so a dollar figure is an estimate at list price. `metered`: billed per token, money. */
export const ApplicationBillingSchema = StringEnum(["plan", "metered"] as const);
export type ApplicationBilling = Static<typeof ApplicationBillingSchema>;

/**
 * What the model's provider is, in the words the terminal footer shows beside the model: a sign-in or plan key
 * (`subscription`), a vendor CLI (`CLI`), another stored login (`account`), models served from this machine (`local`),
 * or a metered `API key`.
 */
export const ApplicationProviderKindSchema = StringEnum([
	"subscription",
	"API key",
	"account",
	"CLI",
	"local",
] as const);
export type ApplicationProviderKind = Static<typeof ApplicationProviderKindSchema>;

/** The session's selected model. Thinking, billing and kind are absent from an older host. */
export const ApplicationModelSchema = Type.Object({
	provider: Type.String(),
	id: Type.String(),
	name: Type.String(),
	input: Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")])),
	thinkingLevel: Type.Optional(ApplicationThinkingLevelSchema),
	/** The levels this model accepts; empty when it has no thinking control. */
	thinkingLevels: Type.Optional(Type.Array(ApplicationThinkingLevelSchema, { maxItems: 7 })),
	billing: Type.Optional(ApplicationBillingSchema),
	kind: Type.Optional(ApplicationProviderKindSchema),
});
export type ApplicationModel = Static<typeof ApplicationModelSchema>;

/**
 * What a model picker marks on a row: the startup default (`ApplicationStartupModel`), a model the catalog added
 * since this release (`models.dev`), or one the catalog lists as deprecated.
 */
export const APPLICATION_MODEL_BADGES = ["default", "new", "deprecated", "off", "needs-key"] as const;
export const ApplicationModelBadgeSchema = StringEnum(APPLICATION_MODEL_BADGES);
export type ApplicationModelBadge = Static<typeof ApplicationModelBadgeSchema>;

/** One model `setModel` accepts, for a picker. */
export const ApplicationModelOptionSchema = Type.Object({
	provider: Type.String({ minLength: 1, maxLength: 128 }),
	id: Type.String({ minLength: 1, maxLength: 256 }),
	name: Type.String({ maxLength: 256 }),
	billing: ApplicationBillingSchema,
	/** List price in US dollars per million input and output tokens; zero for a model without pricing. */
	cost: Type.Optional(Type.Object({ input: Type.Number({ minimum: 0 }), output: Type.Number({ minimum: 0 }) })),
	/** The model can think (its levels are known once it is selected). */
	reasoning: Type.Optional(Type.Boolean()),
	contextWindow: Type.Optional(u64()),
	kind: Type.Optional(ApplicationProviderKindSchema),
	/** What a picker marks on the row; absent when none applies. */
	badges: Type.Optional(Type.Array(ApplicationModelBadgeSchema, { maxItems: APPLICATION_MODEL_BADGES.length })),
});
export type ApplicationModelOption = Static<typeof ApplicationModelOptionSchema>;
const ModelOptionsSchema = Type.Array(ApplicationModelOptionSchema, { maxItems: 2000 });

/**
 * The model a new chat starts with and which settings decide it: `run` when this process's options override the
 * files, else `project` when this folder's settings name one, else `global`. A `provider` without an `id` starts with
 * that provider's automatic model; neither starts with the automatic choice.
 */
export const ApplicationStartupModelSchema = Type.Object({
	source: StringEnum(["global", "project", "run"] as const),
	provider: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	id: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	/** Saved default reasoning effort (`defaultThinkingLevel`), when set. */
	thinkingLevel: Type.Optional(ApplicationThinkingLevelSchema),
});
export type ApplicationStartupModel = Static<typeof ApplicationStartupModelSchema>;

/** The session's spend so far, money apart from plan estimates (US dollars). */
export const ApplicationUsageSchema = Type.Object({
	/** Billed per token: money. */
	metered: Type.Number({ minimum: 0 }),
	/** Replies a plan paid for, at list price: an estimate, not money. */
	planEstimate: Type.Number({ minimum: 0 }),
	/** Replies that spent tokens on a model without pricing; neither sum includes them. */
	unpriced: u64(),
	/** How full the context window is, in percent, when the host knows. */
	contextPercent: Type.Optional(Type.Number({ minimum: 0 })),
	/** The window `contextPercent` is of, in tokens: what `/context` and the footer measure against. */
	contextWindow: Type.Optional(u64()),
	/** Where Octocode compacts automatically, in tokens; the footer's gauge turns red at 80 % of it. */
	compactAt: Type.Optional(u64()),
});
export type ApplicationUsage = Static<typeof ApplicationUsageSchema>;

/**
 * One quota window of a provider as a response, a CLI event or an error last reported it; never polled. The same shape
 * as `QuotaReading` of the ai package's quota parsers.
 */
export const QuotaReadingSchema = Type.Object({
	provider: Type.String({ minLength: 1, maxLength: 128 }),
	/** Stable id of the window within its provider (`primary`, `five_hour`, `requests`). */
	window: Type.String({ minLength: 1, maxLength: 64 }),
	/** The window as a person reads it: `5h`, `week`, `requests`. */
	label: Type.String({ maxLength: 128 }),
	/** Share of the window used, 0 to 1. */
	usedFraction: Type.Number({ minimum: 0, maximum: 1 }),
	/** When the window resets or refills (ms since the epoch); absent when the source named no time. */
	resetsAt: Type.Optional(Type.Number()),
	/** `plan`: a subscription allowance (hours or days). `rate`: an API rate limit that refills within a minute. */
	kind: StringEnum(["plan", "rate"] as const),
	source: StringEnum(["header", "event", "error"] as const),
	/** When the reading was taken (ms since the epoch). */
	observedAt: Type.Number(),
});
export type QuotaReading = Static<typeof QuotaReadingSchema>;
const QuotaSchema = Type.Array(QuotaReadingSchema, { maxItems: 64 });

/** Switch the session to a model the host lists; an unknown model fails the command. */
export const SetModelCommandSchema = Type.Object(
	{
		...applicationCommandIdentity,
		action: Type.Literal("setModel"),
		provider: Type.String({ minLength: 1, maxLength: 128 }),
		modelId: Type.String({ minLength: 1, maxLength: 256 }),
		/** Also save the model as the startup default, in `scope` (global by default). */
		persist: Type.Optional(Type.Boolean()),
		scope: Type.Optional(StringEnum(["global", "project"] as const)),
	},
	{ additionalProperties: false },
);

/** Ask for a thinking level; the host clamps it to the levels the current model accepts. */
export const SetThinkingCommandSchema = Type.Object(
	{
		...applicationCommandIdentity,
		action: Type.Literal("setThinking"),
		level: ApplicationThinkingLevelSchema,
		/** Also save the level as the startup default (in `scope`, global by default; `"model"` saves per-model). */
		persist: Type.Optional(Type.Boolean()),
		scope: Type.Optional(StringEnum(["global", "project", "model"] as const)),
	},
	{ additionalProperties: false },
);
type ModelCommand = Static<typeof SetModelCommandSchema> | Static<typeof SetThinkingCommandSchema>;

/** The fields after `action` that make two model commands under one id the same request. */
export function modelCommandFields(command: ModelCommand): Record<string, string | boolean> {
	return command.action === "setModel"
		? {
				provider: command.provider,
				modelId: command.modelId,
				...(command.persist ? { persist: true } : {}),
				...(command.scope ? { scope: command.scope } : {}),
			}
		: {
				level: command.level,
				...(command.persist ? { persist: true } : {}),
				...(command.scope ? { scope: command.scope } : {}),
			};
}

export const SessionUsageEventSchema = Type.Object({
	type: Type.Literal("session.usage"),
	usage: ApplicationUsageSchema,
});
/** The latest reading of every quota window the session's providers reported; replaces the previous list. */
export const SessionQuotaEventSchema = Type.Object({ type: Type.Literal("session.quota"), quota: QuotaSchema });
/** The models `setModel` accepts now; replaces the previous list. */
export const SessionModelsEventSchema = Type.Object({
	type: Type.Literal("session.models"),
	models: ModelOptionsSchema,
	/** The startup default as it is now; absent for a session without settings. */
	startupModel: Type.Optional(ApplicationStartupModelSchema),
});

/** Snapshot fields of this module; each is absent until the host publishes it. */
export const applicationModelSnapshotFields = {
	usage: Type.Optional(ApplicationUsageSchema),
	quota: Type.Optional(QuotaSchema),
	models: Type.Optional(ModelOptionsSchema),
	startupModel: Type.Optional(ApplicationStartupModelSchema),
};

/**
 * Why a reply failed, for a client to branch on instead of matching error text. `credential` is a refused sign-in or
 * key (a client points at the provider settings); the rest are rate limits, spend caps, provider overload, a rejected
 * request and a prompt over the context window.
 */
export const ApplicationErrorKindSchema = Type.Union([
	Type.Literal("credential"),
	Type.Literal("rate_limit"),
	Type.Literal("quota"),
	Type.Literal("overloaded"),
	Type.Literal("invalid_request"),
	Type.Literal("context_overflow"),
]);
