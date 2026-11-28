import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import type { FeatureSetup } from "../../../core/features/index.ts";
import { DAY_MS } from "../../shared/util.ts";
import { type PressureRule, type PressureSession, pressureRule } from "./pressure.ts";

/**
 * The recurring-errors rule: a tool error that repeats across sessions is one proposed backlog item. The sensor is the
 * `archive` errors scan over the workspace's sessions (`history/errors.ts`): a group counts when it is not a command's
 * own failure (`classifyError(...).command === false`: a refusal or a tool mistake, the harness's to fix), occurred 3 or
 * more times in 2 or more sessions in a rolling 7 days, and at least once in the last 24 hours. In `on` mode each such
 * signature becomes one item in the backlog state (a proposal), tagged with the signature so a signature is proposed once
 * whatever became of its item; at most 3 per rolling day, and the first run looks only at the 5 with the most errors.
 * `shadow` records the same episodes and files nothing. It never edits prompts, skills, settings or tools.
 */
const HARNESS_RULE = pressureRule({
	id: "recurring-errors",
	enter: 3,
	cooldownMs: DAY_MS,
	escalates: false,
	windows: { shortMs: DAY_MS, longMs: 7 * DAY_MS },
});

/** What the rule reads of one error group of the errors scan (`history/errors.ts`). */
interface ErrorGroupLike {
	tool: string;
	signature: string;
	command: boolean;
	count: number;
	sessions: ReadonlySet<string>;
	/** ISO time of its latest error. */
	last: string;
}

/** The errors scan of a window: its groups. */
export interface ErrorScan {
	groups: readonly ErrorGroupLike[];
}

const MIN_SESSIONS = 2;
const ITEMS_PER_DAY = 3;
const FIRST_RUN_ITEMS = 5;
/** The tag every proposed item carries beside its signature tag. */
export const HARNESS_TAG = "harness-error";

export interface RecurringError {
	tool: string;
	signature: string;
	count: number;
	sessions: number;
	/** The tag that marks its item: stable for a tool and signature. */
	tag: string;
}

/** The tag for one tool's signature: `error-sig-` and 12 hex digits, 21 characters, already as the backlog stores tags (lower-case, at most 32). */
export const errorTag = (tool: string, signature: string): string =>
	`error-sig-${sha256(`${tool}\0${signature}`).slice(0, 12)}`;

/** The groups of `found` (a scan of the last 7 days) that recur, most errors first. */
export function recurringErrors(found: ErrorScan, now: number, rule: PressureRule = HARNESS_RULE): RecurringError[] {
	const recent = new Date(now - (rule.windows?.shortMs ?? DAY_MS)).toISOString();
	return found.groups
		.filter(
			(group) =>
				!group.command && group.count >= rule.enter && group.sessions.size >= MIN_SESSIONS && group.last >= recent,
		)
		.sort((a, b) => b.count - a.count || b.sessions.size - a.sessions.size)
		.map((group) => ({
			tool: group.tool,
			signature: group.signature,
			count: group.count,
			sessions: group.sessions.size,
			tag: errorTag(group.tool, group.signature),
		}));
}

export interface HarnessWatchOptions {
	session: PressureSession;
	/** The scan of the workspace's sessions from `since` (an ISO time) to now. */
	scan: (since: string) => Promise<ErrorScan>;
	/** Whether the board has an item, in any state, with this tag. */
	hasItem: (tag: string) => boolean;
	/** Files the proposal for `error` as an item in the backlog state; returns its ref. */
	propose: (error: RecurringError) => string;
	now?: () => number;
}

/**
 * One pass of the rule: scans, judges each recurring signature through the session (cap, cooldown, shared episodes),
 * proposes in `on` mode, and closes the episodes of signatures that no longer recur. Returns the refs it filed.
 */
export async function checkRecurringErrors(options: HarnessWatchOptions): Promise<string[]> {
	const { session } = options;
	if (session.mode(HARNESS_RULE.id) === "off") return [];
	const now = (options.now ?? Date.now)();
	const found = await options.scan(new Date(now - (HARNESS_RULE.windows?.longMs ?? 7 * DAY_MS)).toISOString());
	const recurring = recurringErrors(found, now);
	const earlier = session.episodes(HARNESS_RULE.id);
	// Only fires that acted count: shadow fires file nothing, so they must not use up the day once the rule is on.
	const today = earlier.filter((row) => row.acted && row.firedAt !== null && row.firedAt > now - DAY_MS).length;
	// The first acting run (no episode has acted yet, shadow ones aside) looks only at the signatures with the most errors; later runs reach the rest, three a day.
	const candidates = !earlier.some((row) => row.acted) ? recurring.slice(0, FIRST_RUN_ITEMS) : recurring;
	let budget = ITEMS_PER_DAY - today;
	const filed: string[] = [];
	for (const error of candidates) {
		if (budget <= 0) break;
		// A signature that has its item is not proposed again and costs none of today's budget.
		if (session.mode(HARNESS_RULE.id) === "on" && options.hasItem(error.tag)) continue;
		const outcome = session.evaluate(HARNESS_RULE, error.tag, error.count, `${error.tool}: ${error.signature}`);
		if (!outcome) continue;
		budget--;
		session.publish(HARNESS_RULE, outcome, error.tag, error.count, `${error.tool}: ${error.signature}`);
		if (outcome.mode !== "on") continue;
		filed.push(options.propose(error));
	}
	const live = new Set(recurring.map((error) => error.tag));
	for (const row of earlier) if (row.state === "open" && !live.has(row.key)) session.evaluate(HARNESS_RULE, row.key, 0);
	return filed;
}

/** At most one scan per this long in a process: the scan reads every transcript of the workspace. */
const SCAN_EVERY_MS = 6 * 3_600_000;

/**
 * A main session checks once its work settles, then at most every 6 hours of its life; subagents do not. A failed or
 * overlapping pass is reported through `onError` and tried again at the next settle.
 */
export function registerHarnessWatch(
	api: Pick<FeatureSetup, "bus">,
	options: () => HarnessWatchOptions | undefined,
	onError: (error: unknown) => void,
): void {
	const now = Date.now;
	let checkedAt = Number.NEGATIVE_INFINITY;
	let running = false;
	api.bus.on("agent_settled", async () => {
		const current = options();
		if (!current || running || now() - checkedAt < SCAN_EVERY_MS) return;
		running = true;
		try {
			const busy = current.session.busyReads;
			await checkRecurringErrors(current);
			// A reading the database refused is judged again at the next settle, not in 6 hours.
			if (current.session.busyReads === busy) checkedAt = now();
		} catch (error) {
			onError(error);
		} finally {
			running = false;
		}
	});
}
