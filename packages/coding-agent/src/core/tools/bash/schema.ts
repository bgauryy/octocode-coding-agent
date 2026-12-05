import { type Static, Type } from "typebox";

/** The per-call output budget, lower than the `bashOutputMaxBytes` setting only; the native `bash` tool declares the same parameter. */
export const maxOutputTokensParameter = Type.Optional(
	Type.Number({
		description: "Result token budget (~4 bytes each, min 100); never raises the byte budget; full output is saved",
	}),
);

/** The timeout field's description; `limits` is what a declaration adds about its own bounds. Every declaration ends on the same default. */
export function bashTimeoutDescription(limits = ""): string {
	return `Seconds before stop${limits}. Unset: never stopped`;
}

export const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: bashTimeoutDescription() })),
	maxOutputTokens: maxOutputTokensParameter,
});

export type BashToolInput = Static<typeof bashSchema>;
