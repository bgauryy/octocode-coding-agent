import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { FeatureContext, FeatureSetup } from "../../../core/features/index.ts";
import { recordProblem } from "../../../core/diagnostics-log.ts";
import { renderPrompt } from "../../../core/prompt-template.ts";
import { attend } from "./attend.ts";
import { type PressureOutcome, type PressureSession, pressureRule } from "./pressure.ts";

/**
 * The stuck rule: a run that goes round in circles. It reads the last 20 events of the run (a tool call with its result,
 * or a reply that called nothing) and finds a streak when the tail is
 *
 * - 4 identical calls with identical results,
 * - 3 identical calls that each failed,
 * - 3 replies that called nothing,
 * - 6 calls alternating between two (call, result) pairs, or
 * - 6 different calls on one file in a row (reading it slice by slice).
 *
 * Polls are not events (a wait, `git status`, a call the loop guard exempts), and an edit that succeeded is progress: it
 * clears the window, so a test rerun after an edit never counts. A streak is told once and ends when the tail stops
 * matching. The note is fixed text that names only the tool, never the output; a second streak of the same run goes to the
 * parent (a subagent) or the user. Nothing here stops the run: that is the loop guard's job.
 */
const WINDOW = 20;
const IDENTICAL = 4;
const FAILING = 3;
const MONOLOGUE = 3;
const ALTERNATING = 6;
const REREAD = 6;

type StuckKind = "identical" | "failing" | "monologue" | "alternating" | "rereading";

export type StuckEvent =
	/** `target`: the one file the call names, when it names exactly one. */
	| { type: "action"; tool: string; call: string; result: string; error: boolean; target?: string }
	| { type: "monologue" };

export interface StuckHit {
	kind: StuckKind;
	/** The tool of the latest call; absent for replies that called nothing. */
	tool?: string;
}

const same = (events: readonly StuckEvent[]): boolean =>
	events.every((event) => event.type === "action" && event.call === (events[0] as { call: string }).call);

const signature = (event: StuckEvent): string => (event.type === "action" ? `${event.call}\0${event.result}` : "");

/** The streak the tail of `events` shows, if any. */
export function stuckIn(events: readonly StuckEvent[]): StuckHit | undefined {
	const last = events.at(-1);
	if (!last) return undefined;
	const tool = last.type === "action" ? last.tool : undefined;
	const tail = (count: number) => (events.length >= count ? events.slice(-count) : undefined);
	const four = tail(IDENTICAL);
	if (four && same(four) && new Set(four.map(signature)).size === 1)
		return { kind: "identical", ...(tool ? { tool } : {}) };
	const three = tail(FAILING);
	if (three && same(three) && three.every((event) => event.type === "action" && event.error))
		return { kind: "failing", ...(tool ? { tool } : {}) };
	const replies = tail(MONOLOGUE);
	if (replies?.every((event) => event.type === "monologue")) return { kind: "monologue" };
	const six = tail(ALTERNATING);
	if (six?.every((event) => event.type === "action")) {
		const [a, b] = [signature(six[0]), signature(six[1])];
		if (a !== b && six.every((event, index) => signature(event) === (index % 2 === 0 ? a : b)))
			return { kind: "alternating", ...(tool ? { tool } : {}) };
	}
	const reads = tail(REREAD);
	const target = last.type === "action" ? last.target : undefined;
	if (target && reads?.every((event) => event.type === "action" && event.target === target))
		return { kind: "rereading", ...(tool ? { tool } : {}) };
	return undefined;
}

/** The one file a call's arguments name (`path`, or every query's `path`), if exactly one. */
export function callTarget(args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	if (typeof args.path === "string") return args.path;
	if (!Array.isArray(args.queries) || args.queries.length === 0) return undefined;
	const paths = new Set(args.queries.map((query) => (isRecord(query) ? query.path : undefined)));
	const [only] = paths;
	return paths.size === 1 && typeof only === "string" ? only : undefined;
}

/** The window of events and the streak state: `record` returns what changed. */
export class StuckDetector {
	private events: StuckEvent[] = [];
	private streak: StuckHit | undefined;

	/** The streak the tail shows now. */
	get current(): StuckHit | undefined {
		return this.streak;
	}

	/** Adds an event; `started` is the streak that began with it, `ended` the one it broke. */
	record(event: StuckEvent): { started?: StuckHit; ended?: StuckHit } {
		this.events.push(event);
		if (this.events.length > WINDOW) this.events.shift();
		const hit = stuckIn(this.events);
		const before = this.streak;
		this.streak = hit;
		if (hit && !before) return { started: hit };
		if (!hit && before) return { ended: before };
		return {};
	}

	/** Progress (a successful edit, a new prompt): the window starts over and a running streak ends. */
	progress(): StuckHit | undefined {
		this.events = [];
		const ended = this.streak;
		this.streak = undefined;
		return ended;
	}
}

/** `stuck` as a pressure rule: one reading per streak, told again once for a second streak, with no cooldown between them. */
const STUCK_RULE = pressureRule({ id: "stuck", enter: 1, cooldownMs: 0, perSession: true });

/** Tools whose repeated calls are polls: a wait on a timer or job. */
const POLLS = new Set(["notify"]);
const GIT_STATUS = /^\s*git\s+status\b/;
const hash = (value: unknown): string => sha256(JSON.stringify(value) ?? "").slice(0, 16);

/** The tool name a streak is keyed and named by. */
const toolOf = (hit: StuckHit): string => hit.tool ?? "none";

const STUCK_NOTE_TYPE = "octocode-stuck";

export interface StuckWatchOptions {
	/** The identity of a call, or undefined for one that is no event (the loop guard's: exempt tools, waiting commands). */
	callKey: (tool: string, args: unknown) => string | undefined;
	/** The session's pressure state; undefined until the session has started. */
	session: () => PressureSession | undefined;
	/** This run's agent id when it is a subagent: its parent hears a second streak. */
	agentId?: () => string | undefined;
	/** Reports a second streak: to the parent of a subagent, else to the user. */
	escalate: (text: string, ctx: FeatureContext) => void;
}

/**
 * Feeds the detector from the session's events and applies the rule's mode: `shadow` records the streak in the monitor
 * ledger and tells nobody; `on` adds the note (first streak) or the report (second streak).
 */
export function registerStuckWatch(api: FeatureSetup, options: StuckWatchOptions): void {
	const detector = new StuckDetector();
	const pending = new Map<string, { tool: string; call: string | undefined; target: string | undefined }>();
	/** A streak whose first reading the database refused: it is judged again with the next event while it lasts. */
	let unjudged: StuckHit | undefined;
	const session = {
		evaluate: (...args: Parameters<PressureSession["evaluate"]>) => options.session()?.evaluate(...args),
		get busyReads() {
			return options.session()?.busyReads ?? 0;
		},
		publish: (...args: Parameters<PressureSession["publish"]>) => options.session()?.publish(...args),
	};
	const finish = (hit: StuckHit) => {
		session.evaluate(STUCK_RULE, toolOf(hit), 0);
	};
	const begin = (hit: StuckHit, ctx: FeatureContext) => {
		const key = toolOf(hit);
		const busy = session.busyReads;
		const outcome = session.evaluate(STUCK_RULE, key, 1, `${hit.kind} ${key}`);
		unjudged = !outcome && session.busyReads > busy ? hit : undefined;
		if (!outcome) return;
		tell(hit, outcome, ctx);
	};
	const tell = (hit: StuckHit, outcome: PressureOutcome, ctx: FeatureContext) => {
		const key = toolOf(hit);
		const sample = `${hit.kind} ${key}`;
		if (outcome.mode === "shadow") {
			session.publish(STUCK_RULE, outcome, key, 1, sample);
			return;
		}
		const tool = hit.tool ?? "";
		if (outcome.action === "escalate") {
			session.publish(STUCK_RULE, outcome, key, 1, sample);
			options.escalate(
				renderPrompt("notices/monitor/pressure-stuck-report.md", { agent: options.agentId?.() ?? "", tool }).trim(),
				ctx,
			);
			return;
		}
		// The note and its ledger record go through `attend`, which records once the send settles; a refused send is logged.
		attend(
			api,
			{
				rule: "stuck",
				value: 1,
				threshold: STUCK_RULE.enter,
				subject: key,
				alertKind: "pressure",
				wakes: false,
				mode: "on",
				sample,
			},
			{
				customType: STUCK_NOTE_TYPE,
				content: renderPrompt("notices/monitor/pressure-stuck.md", { tool }).trim(),
				details: { kind: hit.kind },
				display: false,
			},
			{ how: "note" },
		).catch((error: unknown) => void recordProblem("monitor:stuck", error));
	};
	const apply = (change: { started?: StuckHit; ended?: StuckHit }, ctx: FeatureContext) => {
		if (change.ended) {
			unjudged = undefined;
			finish(change.ended);
		}
		if (change.started) begin(change.started, ctx);
		else if (unjudged && detector.current) begin(detector.current, ctx);
	};
	const reset = () => {
		pending.clear();
		unjudged = undefined;
		const ended = detector.progress();
		if (ended) finish(ended);
	};
	api.bus.on("session_start", reset);
	api.bus.on("before_agent_start", reset);
	api.bus.on("tool_execution_start", async (event) => {
		if (event.parentToolCallId) return;
		const args: unknown = event.args;
		const command = isRecord(args) && typeof args.command === "string" ? args.command : "";
		const polled = POLLS.has(event.toolName) || (event.toolName === "bash" && GIT_STATUS.test(command));
		pending.set(event.toolCallId, {
			tool: event.toolName,
			call: polled ? undefined : options.callKey(event.toolName, event.args),
			target: callTarget(event.args),
		});
	});
	api.bus.on("message_end", async (event, ctx) => {
		const message = event.message;
		if (message.role === "assistant") {
			const acted = Array.isArray(message.content) && message.content.some((part) => part.type === "toolCall");
			if (!acted) apply(detector.record({ type: "monologue" }), ctx);
			return undefined;
		}
		if (message.role !== "toolResult") return undefined;
		const call = pending.get(message.toolCallId);
		pending.delete(message.toolCallId);
		if (!call?.call) return undefined;
		if (call.tool === "file" && !message.isError) {
			unjudged = undefined;
			const ended = detector.progress();
			if (ended) finish(ended);
			return undefined;
		}
		apply(
			detector.record({
				type: "action",
				tool: call.tool,
				call: call.call,
				result: message.isError ? "error" : hash(message.content),
				error: message.isError,
				...(call.target ? { target: call.target } : {}),
			}),
			ctx,
		);
		return undefined;
	});
}
