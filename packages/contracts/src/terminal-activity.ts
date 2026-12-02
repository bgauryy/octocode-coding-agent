import { APPLICATION_NOTICE_KIND } from "./application-notice.ts";
import type { ApplicationActivity } from "./application-activity.ts";

/**
 * Which session activities (`ApplicationActivity`) a terminal transcript draws as rows: what the Node terminal UI
 * shows in its chat. That is a notice, a failure, a user shell's live output, a wake, a retry series that did not
 * succeed (`Retry cancelled`, `Retry failed after N attempts: …`), a compaction the user cancelled, and the lines
 * features write for the user (a job's `Worked …` line, a backlog change, a once-only note, a memory pass, a
 * compaction note). The rest is the activity log a web client lists (model and thinking changes, turn and attempt
 * boundaries, retries that are scheduled or succeed, compaction progress, usage, labels, session names, context edits,
 * feature state, the warnings revision): a terminal shows their effect in the footer, the status line or the working
 * row, or not at all. The Rust client mirrors this rule (`Activity::is_terminal_row`); the wire fixtures keep both
 * equal.
 */

/** Activity kinds that are rows whatever their data. */
const TERMINAL_ROW_ACTIVITY_KINDS: readonly string[] = [
	APPLICATION_NOTICE_KIND,
	// A user `!` command's output while it runs; the client replaces it with the command's card when that arrives.
	"bash_execution_update",
	// `core/wake-entry.ts` `WAKE_TYPE`: the session woke for a timer, a message or an agent.
	"octocode-wake",
];

/** `custom` entries whose line is written for the user (`entryActivity` in `core/application/service/activity-data.ts`). */
const TERMINAL_ROW_CUSTOM_TYPES: readonly string[] = [
	"octocode-turn",
	"octocode-backlog-line",
	"octocode-notice-line",
	"octocode-memory-pass",
	"octocode-compaction-note",
];

const field = (data: unknown, name: string): unknown =>
	typeof data === "object" && data !== null ? (data as Record<string, unknown>)[name] : undefined;

/** True when a terminal transcript draws `activity` as a row. */
export function isTerminalActivityRow(activity: Pick<ApplicationActivity, "kind" | "data" | "outcome">): boolean {
	if (activity.outcome === "failed") return true;
	if (TERMINAL_ROW_ACTIVITY_KINDS.includes(activity.kind)) return true;
	const { data } = activity;
	// The end of a retry series: a success shows as the reply itself; a cancel or a final failure says so.
	if (activity.kind === "auto_retry_end") return field(data, "success") !== true;
	// The user's own cancel, said as a status; a compaction that finished shows its summary instead.
	if (activity.kind === "compaction_end") return field(data, "aborted") === true;
	if (activity.kind !== "custom") return false;
	const customType = field(data, "customType");
	return typeof customType === "string" && TERMINAL_ROW_CUSTOM_TYPES.includes(customType);
}
