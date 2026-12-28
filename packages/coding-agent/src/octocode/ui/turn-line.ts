import { GLYPH, LIGHT_GLYPH } from "@octocodeai/octocode-common/terminal-design";
import { Text } from "@octocodeai/octocode-tui";
import type { FeatureSetup } from "../../core/features/index.ts";
import { setToolInterruptShown } from "../../core/application/interrupted-tools.ts";
import { formatTurnFilesSummary } from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { formatCost, formatDuration } from "../shared/format.ts";
import { modelLookup } from "../shared/util.ts";
import { beginRun, resetRun, settleRun } from "../../utils/run-clock.ts";
import { sessionPhaseOf } from "../shared/session-phase.ts";
import { TurnRun } from "./turn-run.ts";
import { registerPhaseFeed } from "./phase-feed.ts";
import { wakeGateOf } from "../wake/gate.ts";
import { SessionTally } from "./footer/session-tally.ts";

/** How a job ended, as the entry says it: the terminal client composes its line from this. */
type TurnState = "done" | "failed" | "cancelled";

const STATES: readonly TurnState[] = ["done", "failed", "cancelled"];
const STATE_WORD: Record<TurnState, string> = { done: "Done", failed: "Failed", cancelled: "Cancelled" };
const STATE_GLYPH: Record<TurnState, string> = {
	done: LIGHT_GLYPH.done,
	failed: LIGHT_GLYPH.failed,
	cancelled: LIGHT_GLYPH.stopped,
};

/** The session entry (`api.session.appendEntry`, never sent to the model) that carries one turn's summary line (`dropped`: wake nudges skipped after it). */
export const TURN_LINE_TYPE = "octocode-turn";

/** A turn shorter than this, with no tool and no dropped nudge, is not worth a line. */
const MIN_TURN_MS = 3_000;

/** The footer shows the cached share: the line says it only below this, when it explains the cost (also `ui/turn_end.rs`). */
const LOW_CACHE_PERCENT = 80;

/** Waiting shorter than this is not worth a part of the line. */
const MIN_WAITED_MS = 1_000;

const count = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0);

/** The items an entry says its job left open (`open`: their refs); anything else counts none. */
function entryOpenItems(data: unknown): string[] {
	const open = isRecord(data) && Array.isArray(data.open) ? data.open : [];
	return open.filter((ref): ref is string => typeof ref === "string");
}

/** `src/a.ts (+3 -1) · /rewind` for one changed file, `3 files (+9 -2) · /rewind` for more; nothing when none changed. */
function filesText(files: unknown): string {
	const summary = formatTurnFilesSummary(files, sanitizeTerminalText);
	return summary ? `${summary} · /rewind` : "";
}

/**
 * `● Done 4m02s · waited 10m49s · 7 tools · 3 files · 3 agents · ≈$4.12 · cache 61%`, or undefined when the entry holds no usable
 * duration; the fallback text of a client that composes the line itself from the entry's `state`, `files` and counts (the
 * terminal UI, `ui/turn_end.rs`). An entry with no `state` keeps the older `✻ Worked …` form. A part that is zero or unknown is left out, and so is a high cached share.
 * `waited` is the job's time with no run of its own; `2 items still open` closes a job that stopped with items ongoing.
 */
export function turnLineText(data: unknown): string | undefined {
	if (!isRecord(data) || typeof data.ms !== "number" || !Number.isFinite(data.ms)) return undefined;
	const tools = count(data.tools);
	const agents = count(data.agents);
	const cost = formatCost({ cost: count(data.cost), unpriced: data.unpriced === true });
	const cache = Math.round(count(data.cache));
	const dropped = count(data.dropped);
	const waited = count(data.waitedMs);
	const open = entryOpenItems(data).length;
	const state = STATES.find((known) => known === data.state);
	const parts = [
		state ? `${STATE_WORD[state]} ${formatDuration(data.ms)}` : `Worked ${formatDuration(data.ms)}`,
		waited >= MIN_WAITED_MS ? `waited ${formatDuration(waited)}` : "",
		tools ? `${tools} tool${tools === 1 ? "" : "s"}` : "",
		filesText(data.files),
		agents ? `${agents} agent${agents === 1 ? "" : "s"}` : "",
		cost === "cost n/a" ? "" : cost,
		cache && cache < LOW_CACHE_PERCENT ? `cache ${cache}%` : "",
		dropped ? `${dropped} nudge${dropped === 1 ? "" : "s"} dropped` : "",
		open ? `${open} item${open === 1 ? "" : "s"} still open` : "",
	];
	return `${state ? STATE_GLYPH[state] : GLYPH.turn} ${parts.filter(Boolean).join(" · ")}`;
}

/**
 * One dim line when a job ends: after the last assistant block of a job that took at least three seconds or used a tool.
 * A job is the session's own runs and the time it waits for its agents, jobs and timers between them (`shared/session-phase.ts`),
 * so the line is not printed while work the session waits for is running. It is a session entry, so it is not part of the
 * model's context and is drawn again when the session resumes. Subagents never register it (`registerUi` returns first):
 * their sessions have no transcript on screen.
 *
 * Also records whether a tool of the run ended under an interrupt, which the message that follows the aborted row
 * reads so the interrupt is said once.
 */
export function registerTurnLine(api: FeatureSetup): void {
	let counting = false;
	/** The last run of the job was stopped by the user (`agent_settled` `aborted`). */
	let aborted = false;
	// Before the phase feed's own handler: the job ends inside it, and its line reads this.
	api.bus.on("agent_settled", async (event) => {
		aborted = event.aborted;
	});
	registerPhaseFeed(api);
	/** A job is open from its first run until `onJobEnd`; the totals accumulate over all of its runs. */
	let job = false;
	let hasUI = false;
	let cwd: string | undefined;
	const run = new TurnRun();
	/** The files this job's tools changed: the entry's `files`. */
	const changes = new SessionTally();
	api.renderers.entry(TURN_LINE_TYPE, (entry, _options, theme) => {
		const text = turnLineText(entry.data);
		return text ? new Text(theme.fg(entryOpenItems(entry.data).length > 0 ? "warning" : "dim", text), 1, 0) : undefined;
	});
	// A run is every segment from the first start to `agent_settled`: retries, auto-continues, compaction resumes and
	// queued follow-ups start more segments inside it.
	api.bus.on("session_start", async () => {
		job = false;
		counting = false;
	});
	api.bus.on("agent_start", async (_event, ctx) => {
		hasUI = ctx.hasUI;
		cwd = ctx.cwd;
		if (!counting) {
			counting = true;
			// A run this module did not see settle (a replaced session) leaves no start behind.
			resetRun();
			beginRun(Date.now());
		}
		if (!job) {
			job = true;
			run.begin(ctx.sessionManager);
			changes.reset();
			aborted = false;
		}
		setToolInterruptShown(false);
	});
	api.bus.on("tool_result", async (event) => {
		if (job) changes.tool(event);
	});
	api.bus.on("tool_execution_start", async (event) => {
		if (!event.parentToolCallId) run.tool();
	});
	api.bus.on("tool_execution_end", async (event, ctx) => {
		if (!event.parentToolCallId && event.isError && ctx.signal?.aborted) setToolInterruptShown(true);
	});
	api.bus.on("message_end", async (event, ctx) => {
		if (job) run.message(event.message, modelLookup(ctx));
	});
	api.bus.on("session_compact", async (event, ctx) => {
		if (!job) return;
		run.entry(event.compactionEntry, modelLookup(ctx));
		run.recorded(ctx.sessionManager, modelLookup(ctx));
	});
	api.bus.on("session_tree", async (event, ctx) => {
		if (job) run.entry(event.summaryEntry, modelLookup(ctx));
	});
	api.bus.on("agent_end", async (_event, ctx) => {
		if (job) run.recorded(ctx.sessionManager, modelLookup(ctx));
	});
	api.bus.on("agent_settled", async (event, ctx) => {
		// A queued steer or follow-up starts the next segment of this run; an abort drops the queue's turn to the user.
		const continuing = event.willContinue ?? (ctx.hasPendingMessages() && !event.aborted);
		if (counting && settleRun(Date.now(), continuing) !== undefined) counting = false;
	});
	// The line is appended when the job ends, not when a run does: agents the session waits for, a report about to wake it
	// and timers keep the job open, and a job whose work drains with no run left ends with no run to hang the line on.
	sessionPhaseOf(api).onJobEnd((end) => {
		if (!job) return;
		job = false;
		const { tools, agents, cost, unpriced, cache } = run.totals();
		if (!hasUI) return;
		// Nudges the wake gate dropped after this run (`subagents/idle-items.ts`): the record is how they are measured.
		const gate = wakeGateOf(api);
		const dropped = gate.droppedCount();
		if (end.workedMs + end.waitedMs < MIN_TURN_MS && tools === 0 && dropped === 0) return;
		const open =
			end.phase.state === "stopped" ? end.phase.open : end.phase.state === "failed" ? (end.phase.open ?? []) : [];
		const costText = formatCost({ cost, unpriced });
		const state: TurnState = end.phase.state === "failed" ? "failed" : aborted ? "cancelled" : "done";
		const { changes: files } = changes.state(cwd);
		const totals = {
			state,
			ms: end.workedMs,
			...(files ? { files } : {}),
			...(end.waitedMs >= MIN_WAITED_MS ? { waitedMs: end.waitedMs } : {}),
			...(open.length ? { open } : {}),
			...(dropped ? { dropped } : {}),
			tools,
			...(agents ? { agents } : {}),
			...(cost > 0 ? { cost } : {}),
			...(costText && costText !== "cost n/a" ? { costText } : {}),
			...(unpriced ? { unpriced } : {}),
			...(cache ? { cache } : {}),
		};
		// The line is composed here once; a client that cannot import this module (the terminal UI) draws `text`.
		api.session.appendEntry(TURN_LINE_TYPE, { ...totals, text: turnLineText(totals) });
		gate.ackDropped(dropped);
	});
}
