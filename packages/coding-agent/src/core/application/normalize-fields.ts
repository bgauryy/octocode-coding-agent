import type { ApplicationMessage } from "@octocodeai/octocode-contracts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import { rememberJsonLength } from "@octocodeai/octocode-common/json-length";
import { isCredentialError } from "@octocodeai/octocode-ai";

/** Public display values must not retain references to provider objects mutated by later stream chunks. */
export function cloneDisplay<T>(value: T): T {
	return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** `cloneDisplay` that keeps the clone's serialized length, for a value later compared with a size limit. */
export function cloneMeasured<T>(value: T): T {
	if (value === undefined) return value;
	const json = JSON.stringify(value);
	return rememberJsonLength(JSON.parse(json) as T, json.length);
}

/** Copy the fields a message shows besides its content and status from its source. */
const ERROR_KINDS: Readonly<Record<string, NonNullable<ApplicationMessage["errorKind"]>>> = {
	auth: "credential",
	rate_limit: "rate_limit",
	quota: "quota",
	overloaded: "overloaded",
	invalid_request: "invalid_request",
	context_overflow: "context_overflow",
};

function applicationErrorKind(kind: unknown): ApplicationMessage["errorKind"] {
	return typeof kind === "string" && Object.hasOwn(ERROR_KINDS, kind) ? ERROR_KINDS[kind] : undefined;
}

export function applyMessageFields(source: Record<string, unknown>, message: ApplicationMessage): void {
	for (const key of [
		"provider",
		"model",
		"responseId",
		"stopReason",
		"errorMessage",
		"toolCallId",
		"customType",
	] as const)
		if (typeof source[key] === "string") message[key] = source[key];
	if (message.stopReason === "error" && message.errorMessage) {
		// The adapter classified the failure from status and provider code; `auth` is the contract's `credential`.
		const kind = applicationErrorKind(source.errorKind);
		if (kind) message.errorKind = kind;
		// Sessions written before kinds existed: a refused credential is still recognised from its text.
		else if (isCredentialError(message.errorMessage)) message.errorKind = "credential";
	}
	if (source.retried === true) message.retried = true;
	for (const key of ["timestamp", "durationMs"] as const)
		if (typeof source[key] === "number" && Number.isFinite(source[key])) message[key] = source[key];
	if (source.usage && typeof source.usage === "object") message.usage = cloneDisplay(asRecord(source.usage));
	if (source.details !== undefined) message.details = cloneDisplay(source.details);
	const detailKeys =
		source.role === "bashExecution"
			? [
					"command",
					"exitCode",
					"cancelled",
					"truncated",
					"excludeFromContext",
					"fullOutputPath",
					"fullOutputUnavailable",
					"header",
				]
			: source.role === "branchSummary"
				? ["fromId"]
				: source.role === "compactionSummary"
					? ["tokensBefore"]
					: [];
	if (detailKeys.length)
		message.details = cloneDisplay(
			Object.fromEntries(detailKeys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]])),
		);
	if (source.role === "custom" || source.role === "system")
		message.display = source.role === "custom" && (source.display === true || source.display === "only");
}
