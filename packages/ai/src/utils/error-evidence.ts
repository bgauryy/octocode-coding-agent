import { normalizeProviderError } from "./error-body.ts";

/** What a failed request carried besides its text: the HTTP status and the vendor's error codes (lower case). */
export interface ProviderErrorEvidence {
	status?: number;
	codes?: readonly string[];
}

function stringField(node: Record<string, unknown>, key: string): string | undefined {
	const value = node[key];
	return typeof value === "string" && value !== "" && value !== "error" ? value.toLowerCase() : undefined;
}

/**
 * The codes of an error body: OpenAI's `code`/`type`, Anthropic's `error.type`, Google's `error.status` (the gRPC
 * name), a body that is the error object itself (the OpenAI SDK's `error` field), or a one-element array of them.
 */
function bodyCodes(body: string | undefined): string[] {
	if (!body) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		// A body that is not JSON (an HTML gateway page, plain text) carries no code; its text is classified instead.
		return [];
	}
	const first: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
	if (typeof first !== "object" || first === null) return [];
	const outer = first as Record<string, unknown>;
	const inner =
		typeof outer.error === "object" && outer.error !== null ? (outer.error as Record<string, unknown>) : outer;
	return [stringField(inner, "code"), stringField(inner, "type"), stringField(inner, "status")].filter(
		(code): code is string => code !== undefined,
	);
}

/** The status and codes of a thrown provider error; Bedrock names its failures by exception class (`ThrottlingException`). */
export function providerErrorEvidence(error: unknown): ProviderErrorEvidence {
	const { status, body } = normalizeProviderError(error);
	const named = error instanceof Error && error.name.endsWith("Exception") ? [error.name.toLowerCase()] : [];
	const codes = [...new Set([...bodyCodes(body), ...named])];
	return { ...(status === undefined ? {} : { status }), ...(codes.length > 0 ? { codes } : {}) };
}
