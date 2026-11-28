import type { TSchema } from "typebox";
import type { ToolValidationFailure } from "@octocodeai/octocode-ai";
import { withReason } from "../../../shared/reason.ts";

type Shape = { properties?: Record<string, TSchema>; required?: string[] };

/**
 * A tool declared with its common fields and validated against all of them. The rest are named in the description and
 * stay valid: a call that uses one is accepted, and a call that fails on one is answered with that field's schema.
 */
export interface DeclaredFields<T extends TSchema> {
	/** The schema the model sees: only `declare`d fields. */
	parameters: T;
	/** Every field, `reason` first, no field beyond them. */
	validationParameters: TSchema;
	/** The fields left out of `parameters`, in declaration order. */
	hidden: string[];
	/** One description line naming `hidden`, or empty when none is. */
	more: string;
	/** A rejected call's field schemas, for `validationHint`. */
	hint: (failure: ToolValidationFailure) => string | undefined;
}

/** `full` declaring only `declare` (the fields it has), validating against all of `full`. */
export function declaredFields<T extends TSchema>(full: T, declare: readonly string[]): DeclaredFields<T> {
	const { properties = {}, required = [] } = full as unknown as Shape;
	const shown = new Set(declare);
	const picked = Object.fromEntries(Object.entries(properties).filter(([name]) => shown.has(name)));
	const hidden = Object.keys(properties).filter((name) => !shown.has(name) && name !== "reason");
	return {
		parameters: { ...full, properties: picked, required: required.filter((name) => shown.has(name)) },
		validationParameters: { ...withReason(full), additionalProperties: false },
		hidden,
		more: hidden.length > 0 ? `Also accepted: ${hidden.join(", ")}; a rejected call returns their schema.` : "",
		hint: (failure) => {
			const named = hidden.filter((name) => failure.properties.includes(name));
			if (named.length === 0) return undefined;
			return `Field schema (JSON Schema):\n${JSON.stringify(Object.fromEntries(named.map((name) => [name, properties[name]])))}`;
		},
	};
}
