import type { AssistantMessage, ErrorKind } from "../types.ts";
import { isCredentialError, isModelAccessError } from "./credential-errors.ts";
import type { ProviderErrorEvidence } from "./error-evidence.ts";
import { isContextOverflow } from "./overflow.ts";
import {
	buildProviderErrorPattern,
	isRateLimitedText,
	isRejectedRequestText,
	isUsageLimitError,
	statusCodes,
} from "./retry-classes.ts";

/** The provider is short of capacity right now (as opposed to the caller exceeding its own limit). */
const OVERLOADED_PATTERN = buildProviderErrorPattern([
	"overloaded",
	"server_busy",
	"servers are currently busy",
	"currently experiencing high demand",
	"model is at capacity",
	statusCodes("503|529"),
	"service.?(?:is.?)?(?:temporarily.?)?unavailable",
	"\\bUNAVAILABLE\\b",
]);

/** The provider refused the request itself: resending it unchanged fails the same way. */
const INVALID_REQUEST_PATTERN = buildProviderErrorPattern([
	"invalid[_ ]request",
	"INVALID_ARGUMENT",
	"ValidationException",
	statusCodes("400|422"),
]);

/** Google's gRPC status for an exhausted quota or rate: always a throttle once billing limits are ruled out. */
const RESOURCE_EXHAUSTED_PATTERN = /RESOURCE_EXHAUSTED/;

const QUOTA_CODES = new Set([
	"insufficient_quota",
	"billing_hard_limit_reached",
	"billing_not_active",
	"usage_limit_reached",
	"enforced_spend_limit_reached",
]);
const OVERFLOW_CODES = new Set(["context_length_exceeded", "request_too_large"]);
const AUTH_CODES = new Set(["invalid_api_key", "incorrect_api_key", "authentication_error", "unauthenticated"]);
const RATE_CODES = new Set([
	"rate_limit_error",
	"rate_limit_exceeded",
	"resource_exhausted",
	"throttlingexception",
	"toomanyrequestsexception",
]);
const OVERLOADED_CODES = new Set(["overloaded_error", "overloaded", "serviceunavailableexception", "unavailable"]);
const INVALID_CODES = new Set(["invalid_request_error", "invalid_request", "invalid_argument", "validationexception"]);

const hasCode = (codes: readonly string[], set: Set<string>) => codes.some((code) => set.has(code));

/**
 * The kind of a failed assistant message, or undefined for a message that did not fail or whose failure fits no kind.
 * The HTTP status and the vendor's error codes (`evidence`) decide first; the text only settles what they leave open,
 * so a vendor's rewording does not move a kind. The order settles overlaps: an overflow or billing limit is often
 * worded as a 400 or a 429, and a refused credential as a 400 `INVALID_ARGUMENT`, so the specific kinds come before
 * the status-shaped ones.
 */
export function classifyErrorKind(
	message: AssistantMessage,
	evidence: ProviderErrorEvidence = {},
): ErrorKind | undefined {
	const text = message.errorMessage;
	if (message.stopReason !== "error" || !text) return undefined;
	const { status } = evidence;
	const codes = evidence.codes ?? [];
	if (status === 413 || hasCode(codes, OVERFLOW_CODES) || isContextOverflow(message)) return "context_overflow";
	if (hasCode(codes, QUOTA_CODES) || isUsageLimitError(text)) return "quota";
	if (
		status === 401 ||
		(status === 403 && !isModelAccessError(text)) ||
		hasCode(codes, AUTH_CODES) ||
		isCredentialError(text)
	)
		return "auth";
	if (status === 429 || hasCode(codes, RATE_CODES)) return "rate_limit";
	if (status === 503 || status === 529 || hasCode(codes, OVERLOADED_CODES)) return "overloaded";
	if (status === 400 || status === 422 || hasCode(codes, INVALID_CODES)) return "invalid_request";
	if (isRateLimitedText(text) || RESOURCE_EXHAUSTED_PATTERN.test(text)) return "rate_limit";
	if (OVERLOADED_PATTERN.test(text)) return "overloaded";
	if (isRejectedRequestText(text) || INVALID_REQUEST_PATTERN.test(text)) return "invalid_request";
	return undefined;
}
