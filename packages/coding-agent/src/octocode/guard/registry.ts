import { createHash } from "node:crypto";
import type { WarningInput } from "@octocodeai/octocode-contracts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { KIND_WORDS } from "./report.ts";
import type { GateResult } from "./store.ts";
import { REVIEW_KINDS, type Review, type ReviewKind } from "./types.ts";
import { visible } from "./visible.ts";

/**
 * What the loaders found this process, kind by kind: the reviews `/security`, `/harness` and the web list without loading
 * again, and the one start-up line. A loader replaces its kind's entry each time it runs (a reload, a new session).
 */

/** The `security.enforce` word of each kind; a kind without one (`agent`) is always enforced. */
const SETTING: Partial<Record<ReviewKind, string>> = { hook: "hooks", mcp: "mcp", skill: "skills" };

/** Whether `security.enforce` keeps unapproved items of `kind` off (the global setting; a project cannot change it). */
export function enforces(
	settings: { security?: { enforce?: readonly string[] } } | undefined,
	kind: ReviewKind,
): boolean {
	const word = SETTING[kind];
	if (word === undefined) return true;
	const enforce: readonly string[] = settings?.security?.enforce ?? SETTINGS_DEFAULTS.security.enforce;
	return enforce.includes(word);
}

interface KindState {
	result: GateResult;
	enforced: boolean;
}

const found = new Map<ReviewKind, KindState>();

/** Records a loader's gate result for its kind. */
export function recordGate(kind: ReviewKind, result: GateResult, enforced: boolean): void {
	found.set(kind, { result, enforced });
}

/** Every review the loaders produced, by kind order. */
export function knownReviews(): Review[] {
	return REVIEW_KINDS.flatMap((kind) => found.get(kind)?.result.reviews ?? []);
}

/** Whether a review's item is off because of the guard (enforced and not approved). */
export function isWithheld(review: Review): boolean {
	return review.word !== "approved" && found.get(review.item.kind)?.enforced === true;
}

/** A start-up notice; a warning also carries its warnings-registry entry. */
export interface GuardNotice {
	text: string;
	level: "info" | "warning";
	warning?: WarningInput;
}

/**
 * The start-up notices: each store fault and the count of what is off (warnings), and the one-time import (info).
 * Empty when there is nothing to say.
 */
export function guardNotices(): GuardNotice[] {
	const states = [...found.values()];
	const withheld = knownReviews().filter(isWithheld);
	const off = withheld.length;
	const imported = states.reduce((sum, state) => sum + state.result.imported, 0);
	const notices: GuardNotice[] = [];
	for (const state of states) {
		const fault = state.result.warning;
		if (fault)
			notices.push({
				text: fault,
				level: "warning",
				warning: {
					id: `security:store:${createHash("sha1").update(fault).digest("hex").slice(0, 12)}`,
					source: "security",
					severity: "warning",
					title: fault.split("\n")[0] ?? fault,
					detail: fault.split("\n").slice(1).filter(Boolean),
					fix: { command: "/security" },
				},
			});
	}
	if (imported)
		notices.push({
			text: `Recorded ${imported} existing global item${imported === 1 ? "" : "s"} as approved (first run of the security review); /security lists them.`,
			level: "info",
		});
	if (off)
		notices.push({
			text: `${off} item${off === 1 ? " is" : "s are"} off until you check ${off === 1 ? "it" : "them"} in /security: ${withheldNames(withheld)}`,
			level: "warning",
			warning: {
				id: "security:off",
				source: "security",
				severity: "warning",
				title: `${off} item${off === 1 ? " is" : "s are"} off until checked`,
				detail: [withheldNames(withheld)],
				fix: { command: "/security" },
			},
		});
	return notices;
}

/** How many withheld items the start-up line names; the rest are counted. */
const NAMED_OFF = 3;

/** `MCP server demo, skill lint and 2 more`: the first withheld items by kind and name, so the line says what is off. */
function withheldNames(reviews: readonly Review[]): string {
	const names = reviews.slice(0, NAMED_OFF).map(({ item }) => `${KIND_WORDS[item.kind]} ${visible(item.label)}`);
	const more = reviews.length - names.length;
	return more > 0 ? `${names.join(", ")} and ${more} more` : names.join(", ");
}

/** Forgets everything recorded (tests). */
export function resetGateRecords(): void {
	found.clear();
}
