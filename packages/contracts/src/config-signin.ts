import { Type, type Static } from "typebox";
import { MAX_CREDENTIAL_KEY_LENGTH, ProviderIdSchema } from "./config-commands.ts";
import { StringEnum } from "./schema.ts";

/** An address the page may show as a link. Only web links: the page never gets another scheme to open. */
const WebUrlSchema = Type.String({ pattern: "^https?://[^\\s\\u0000-\\u001f\\u007f]+$", maxLength: 2048 });
const SignInTextSchema = Type.String({ maxLength: 1000 });

/** What a running sign-in tells the page, in order. Mirrors the runtime's login events; none carries a credential. */
export const SignInEventSchema = Type.Union([
	Type.Object(
		{
			type: Type.Literal("info"),
			message: SignInTextSchema,
			links: Type.Optional(
				Type.Array(
					Type.Object(
						{ url: WebUrlSchema, label: Type.Optional(Type.String({ maxLength: 200 })) },
						{ additionalProperties: false },
					),
					{ maxItems: 8 },
				),
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{ type: Type.Literal("auth_url"), url: WebUrlSchema, instructions: Type.Optional(SignInTextSchema) },
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("device_code"),
			userCode: Type.String({ minLength: 1, maxLength: 64 }),
			verificationUri: WebUrlSchema,
			expiresInSeconds: Type.Optional(Type.Number({ minimum: 0 })),
		},
		{ additionalProperties: false },
	),
	Type.Object({ type: Type.Literal("progress"), message: SignInTextSchema }, { additionalProperties: false }),
]);
export type SignInEvent = Static<typeof SignInEventSchema>;

/** A question the sign-in is waiting on. The page answers it with `action: "answer"` and this `id`. */
export const SignInPromptSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 64 }),
		type: StringEnum(["text", "secret", "select", "manual_code"] as const),
		message: SignInTextSchema,
		placeholder: Type.Optional(Type.String({ maxLength: 200 })),
		options: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1, maxLength: 200 }),
						label: Type.String({ maxLength: 200 }),
						description: Type.Optional(Type.String({ maxLength: 400 })),
					},
					{ additionalProperties: false },
				),
				{ maxItems: 50 },
			),
		),
	},
	{ additionalProperties: false },
);
export type SignInPrompt = Static<typeof SignInPromptSchema>;

export const SIGN_IN_STATUSES = ["idle", "running", "succeeded", "failed", "cancelled"] as const;

/** `POST /api/admin/config/signin` replies with this. `error` is redacted fixed-length text, never a token. */
export const SignInStateSchema = Type.Object(
	{
		provider: ProviderIdSchema,
		status: StringEnum(SIGN_IN_STATUSES),
		events: Type.Array(SignInEventSchema, { maxItems: 32 }),
		prompt: Type.Optional(SignInPromptSchema),
		error: Type.Optional(Type.String({ maxLength: 500 })),
		/** True when the sign-in stored its credential but a later step failed: the page reads the snapshot again. */
		credentialSaved: Type.Optional(Type.Boolean()),
		/** When a running sign-in is abandoned by the host, in epoch milliseconds. */
		expiresAt: Type.Optional(Type.Number({ minimum: 0 })),
	},
	{ additionalProperties: false },
);
export type SignInState = Static<typeof SignInStateSchema>;

/**
 * `POST /api/admin/config/signin`: start, poll, answer or cancel the host-run OAuth sign-in of one provider. The host
 * runs the login; the page only shows its events and relays the user's answers (`value` may be a pasted code or a
 * secret, so it travels in this request body only). At most one sign-in runs per provider.
 */
export const SignInCommandSchema = Type.Union([
	Type.Object({ action: Type.Literal("start"), provider: ProviderIdSchema }, { additionalProperties: false }),
	Type.Object({ action: Type.Literal("status"), provider: ProviderIdSchema }, { additionalProperties: false }),
	Type.Object({ action: Type.Literal("cancel"), provider: ProviderIdSchema }, { additionalProperties: false }),
	Type.Object(
		{
			action: Type.Literal("answer"),
			provider: ProviderIdSchema,
			promptId: Type.String({ minLength: 1, maxLength: 64 }),
			value: Type.String({ maxLength: MAX_CREDENTIAL_KEY_LENGTH, pattern: "^[^\\u0000-\\u001f\\u007f]*$" }),
		},
		{ additionalProperties: false },
	),
]);
export type SignInCommand = Static<typeof SignInCommandSchema>;
