/**
 * The seam where model policy is decided. An adapter extracts plain facts about a request (`policy-facts.ts` beside it),
 * hands them to the registered planner and applies the plan it gets back. The app registers the planner at startup
 * (the Rust one, `core/rust-core/model-planner.ts`); `packages/ai` imports neither the app nor the addon.
 *
 * A request that needs a plan while no planner is registered fails with `ModelPlannerMissingError`: there is no
 * fallback implementation to silently decide instead.
 */
import type {
	AnthropicCacheDecision,
	AnthropicCacheFacts,
	AnthropicRequestFacts,
	AnthropicRequestPlan,
	AnthropicThinkingFacts,
	AnthropicThinkingPlan,
	OutputLimitFacts,
	OutputLimitPlan,
} from "./api/anthropic-messages/plan-types.ts";
import type {
	BedrockCacheDecision,
	BedrockCacheFacts,
	BedrockRequestDecision,
	BedrockRequestFacts,
	BedrockThinkingFacts,
	BedrockThinkingPlan,
} from "./api/bedrock-converse-stream/plan-types.ts";
import type {
	GoogleRequestDecision,
	GoogleRequestFacts,
	GoogleThinkingDecision,
	GoogleThinkingFacts,
} from "./api/ai-sdk/google-plan-types.ts";
import type {
	CompletionsMarksDecision,
	CompletionsMarksFacts,
	CompletionsReasoningDecision,
	CompletionsReasoningFacts,
	CompletionsRequestDecision,
	CompletionsRequestFacts,
	ResponsesLimitsDecision,
	ResponsesLimitsFacts,
	ResponsesRequestDecision,
	ResponsesRequestFacts,
} from "./api/openai-plan-types.ts";
import type { ModelThinkingLevel, ThinkingLevel } from "./types.ts";

/** The facts the retry decision reads (`crates/octocode-core-ai/src/policy/retry.rs`). */
export interface RetryFacts {
	attempt: number;
	maxRetries: number;
	baseDelayMs: number;
	maxAgentDelayMs: number;
	offlineIntervalMs: number;
	offlineMaxMs: number;
	failure: { offlineText: boolean; clearsWithWaiting: boolean; timeout: boolean; retryAfterMs?: number };
	elapsedMs: number;
	sinceRequestStartMs: number;
	offlineMs?: number;
	random: [number, number];
}

/**
 * The retry decision: `retry` after `delayMs` (`maxAttempts` the series may make, 0 while offline), or `stop` because
 * the series spent its budget, the provider asked for a wait past the cap (`note` says so) or the outage outlasted
 * `offlineMaxMs`.
 */
export type RetryPlan =
	| { action: "retry"; delayMs: number; maxAttempts: number; offline: boolean }
	| { action: "stop"; reason: "budget" | "beyond-cap" | "offline-limit"; note?: string };

/**
 * A run's request budget (`crates/octocode-core-ai/src/policy/request_budget.rs`): `soft` when already decided, else
 * from `limits.run.maxRequests` (`configured`, 0 is none) and whether a user is present.
 */
export interface RequestBudgetFacts {
	soft?: number;
	configured?: number;
	attended?: boolean;
	requests?: number;
	granted?: number;
}
/** The soft and hard limits (the hard before any grant), and whether `requests` is due the note or the stop. */
export interface RequestBudgetPlan {
	soft: number;
	hard: number;
	note: boolean;
	stop: boolean;
}

/**
 * The loop guard's decision (`crates/octocode-core-ai/src/policy/loop_guard.rs`) for a counted result (its streak
 * `count`, the recent calls) or for a call that would repeat the streak; `counts` are `limits.loop`, else built in.
 */
export type LoopGuardFacts = { counts?: { noteAt: number; stopAt: number; haltAt: number } } & (
	| {
			phase: "result";
			count: number;
			failed: boolean;
			checked?: boolean;
			history?: readonly { key: string; failed: boolean }[];
	  }
	| { phase: "call"; count: number }
);
/** The note due, a failing cycle's period (it ends the run), and whether the run ends past `haltAt`. */
export interface LoopGuardPlan {
	haltAt: number;
	notice?: "note" | "stop";
	cycle?: number;
	halt: boolean;
}

/** What the `thinking-level` decision reads of a model, and the level asked for. */
export interface ThinkingLevelFacts {
	reasoning: boolean;
	thinkingLevelMap?: Record<string, string | null>;
	noLevels?: true;
	level: ModelThinkingLevel | ThinkingLevel;
}
/** The levels a model supports, the level a request is sent as, and the level its effort field carries. */
export interface ThinkingLevelPlan {
	supported: ModelThinkingLevel[];
	level: ModelThinkingLevel;
	effort?: ModelThinkingLevel;
}

/** A session's context decisions (`crates/octocode-core-ai/src/policy/context.rs`); the app extracts the facts. */
export interface ContextRoomFacts {
	contextWindow: number;
	reserveTokens: number;
	maxInputTokens?: number;
}
export interface CompactionTriggerFacts extends ContextRoomFacts {
	enabled: boolean;
	triggerTokens?: number;
	maxOutputTokens?: number;
	replyRoomTokens: number;
	contextTokens: number;
	pacing?: CompactionPacingFacts;
}
export interface CompactionTriggerPlan {
	thresholdTokens: number;
	windowLimitTokens: number;
	compact: boolean;
	exceeds: boolean;
	pacing?: CompactionPacingPlan;
}
/** Compaction pacing: the thrash breaker, the recovery band and the compact tool's cooldown. The app keeps the state. */
export interface CompactionPacingFacts {
	/** Turns since the last compaction; absent before the first. */
	turnsSinceCompaction?: number;
	/** Automatic compactions in a row that came within the refill window of the previous one. */
	streak: number;
	/** The last automatic compaction left the context above the recovery band. */
	poorRecovery: boolean;
	/** `contextTokens` measures the context now; an unmeasured context counts as recovered. */
	measured: boolean;
	/** A compaction finished, or its recovery was measured: the plan gives the state after it. */
	event?: { kind: "compacted"; manual: boolean; item: boolean } | { kind: "recovery-measured"; automatic: boolean };
}
export interface CompactionPacingPlan {
	/** `contextTokens` is within the recovery band of the threshold (or unmeasured, or the window unknown). */
	recovered: boolean;
	turnsSinceCompaction?: number;
	streak: number;
	poorRecovery: boolean;
	/** Refuse an automatic threshold compaction or early summary now. */
	stopThreshold: boolean;
	/** Refuse an overflow or agent-requested compaction now (the recovery band does not apply). */
	stopForced: boolean;
	/** Why the compact tool refuses now, if it does. */
	compactTool?: "thrash" | "cooldown";
}
export interface CompactionCutFacts {
	entries: {
		id: string;
		compaction?: true;
		cutPoint?: true;
		turnStart?: true;
		hasUser?: true;
		hasAssistant?: true;
		messages: number;
		recentTokens: number;
		visible?: true;
		assistantEntry?: true;
		contextEdit?: true;
		replaces?: string;
	}[];
	keepRecentTokens: number;
}
export interface CompactionCutPlan {
	firstKeptEntryIndex: number;
	turnStartIndex: number;
	isSplitTurn: boolean;
}

/** The order a tool call is judged in (`crates/octocode-core-ai/src/policy/gate_steps.rs`), for a call from `entry`. */
export interface GateStepsFacts {
	entry: "tool" | "hook";
}
export interface GateStepsPlan {
	/** The steps in order; `audited` steps record their refusal. */
	steps: { name: string; audited: boolean }[];
	/** What runs again, in order, on a call a step rewrote. */
	recheck: ("invariants" | "loop")[];
}

/** How many queued messages the next drain takes (`crates/octocode-core-ai/src/policy/queue_drain.rs`). */
export type QueueDrainFacts = { mode: "all" | "one-at-a-time" } &
	/** Compact queue metadata; no message bodies or trailing flags cross the bridge. */
	(
		| { length: number; leadingTogether: number }
		/** The explicit flags form remains accepted for existing planner callers. */
		| { together: boolean[] }
	);

/** A provider's rate-limit cool-down (`crates/octocode-core-ai/src/policy/cooldown.rs`): its end and the pause it used. */
export interface CooldownPlan {
	until: number;
	pauseMs: number;
}
/** What one rate limit records, given the cool-down last recorded for its provider. */
export interface CooldownRecordFacts {
	previous?: CooldownPlan;
	failure: { now: number; startedAt?: number; retryAfterMs?: number; maxBackoffMs?: number };
}
/** One look at a cool-down by a request start; `random` is a draw in `[0, 1)`. */
export interface CooldownWaitFacts {
	remainingMs: number;
	maxWaitMs: number;
	random: number;
}
export type CooldownWaitPlan =
	| { action: "go" }
	| { action: "refuse" }
	| { action: "wait"; jitterMs: number; sleepMs: number };
/** Whether children of one prompt prefix save by waiting for the first one's cache entry. */
export interface StaggerPaysFacts {
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	/** The request may hit a cache: retention is not `none` and the provider has a cache. */
	cacheable: boolean;
}

/**
 * What an abort does to a running tool call (`crates/octocode-core-ai/src/policy/tool_abort.rs`): the tool's declared
 * grace, and how long after the abort it settled (absent while it has not).
 */
export interface ToolAbortFacts {
	abortGraceMs?: number;
	settledAfterMs?: number;
}
/** The grace the tool gets, and whether it is abandoned with `text` as its result. */
export interface ToolAbortPlan {
	graceMs: number;
	abandoned: boolean;
	text?: string;
}

/**
 * The bash run plan (`crates/octocode-core-ai/src/policy/bash_plan.rs`): one decision per `op`, and its plan echoes the
 * `op`. Command matching reads the command text only; the host passes settings, the environment value and defaults.
 */
export type BashPlanFacts =
	| { op: "timeout"; requested?: unknown }
	| { op: "background-after"; setting?: number; env?: string; defaultSeconds: number }
	| {
			op: "run";
			command: string;
			timeout?: unknown;
			afterSetting?: number;
			afterEnv?: string;
			defaultAfterSeconds: number;
			longAfterSeconds: number;
			deliberateMaxSeconds: number;
			patterns?: readonly string[];
	  }
	| { op: "known-long"; command: string; patterns?: readonly string[] }
	| { op: "sleep-hint"; command: string; hasNotifyTool: boolean }
	| { op: "budget"; maxBytes: number; maxOutputTokens?: number; defaultBytes: number; defaultLines: number };

export type BashPlanOf<Op extends BashPlanFacts["op"]> = Extract<BashPlan, { op: Op }>;

export type BashPlan =
	| { op: "timeout"; seconds: number; clamped: boolean }
	| { op: "background-after"; seconds: number }
	| {
			op: "run";
			timeout: number;
			clamped: boolean;
			movable: boolean;
			auto: boolean;
			deliberate: boolean;
			capped: boolean;
			/** The call's own timeout, when it names one: a command that moves to the background is stopped this long after it started. */
			stopAfterSeconds?: number;
	  }
	| { op: "known-long"; long: boolean }
	| { op: "sleep-hint"; hint?: string }
	| { op: "budget"; maxBytes: number; maxLines: number };

/** Each decision: its facts in, its plan out. Both are JSON-serializable. */
export interface ModelPlanKinds {
	"anthropic-cache": { facts: AnthropicCacheFacts; plan: AnthropicCacheDecision };
	"anthropic-thinking": { facts: AnthropicThinkingFacts; plan: AnthropicThinkingPlan };
	"anthropic-request": { facts: AnthropicRequestFacts; plan: AnthropicRequestPlan };
	"output-limit": { facts: OutputLimitFacts; plan: OutputLimitPlan };
	"responses-request": { facts: ResponsesRequestFacts; plan: ResponsesRequestDecision };
	"responses-limits": { facts: ResponsesLimitsFacts; plan: ResponsesLimitsDecision };
	"completions-marks": { facts: CompletionsMarksFacts; plan: CompletionsMarksDecision };
	"completions-reasoning": { facts: CompletionsReasoningFacts; plan: CompletionsReasoningDecision };
	"completions-request": { facts: CompletionsRequestFacts; plan: CompletionsRequestDecision };
	"bedrock-cache": { facts: BedrockCacheFacts; plan: BedrockCacheDecision };
	"bedrock-request": { facts: BedrockRequestFacts; plan: BedrockRequestDecision };
	"bedrock-thinking": { facts: BedrockThinkingFacts; plan: BedrockThinkingPlan };
	"google-thinking": { facts: GoogleThinkingFacts; plan: GoogleThinkingDecision };
	"google-request": { facts: GoogleRequestFacts; plan: GoogleRequestDecision };
	retry: { facts: RetryFacts; plan: RetryPlan };
	"request-budget": { facts: RequestBudgetFacts; plan: RequestBudgetPlan };
	"loop-guard": { facts: LoopGuardFacts; plan: LoopGuardPlan };
	"gate-steps": { facts: GateStepsFacts; plan: GateStepsPlan };
	"queue-drain": { facts: QueueDrainFacts; plan: { count: number } };
	"cooldown-record": { facts: CooldownRecordFacts; plan: CooldownPlan };
	"cooldown-wait": { facts: CooldownWaitFacts; plan: CooldownWaitPlan };
	"stagger-pays": { facts: StaggerPaysFacts; plan: { pays: boolean } };
	"thinking-level": { facts: ThinkingLevelFacts; plan: ThinkingLevelPlan };
	"context-room": { facts: ContextRoomFacts; plan: { tokens: number } };
	"compaction-trigger": { facts: CompactionTriggerFacts; plan: CompactionTriggerPlan };
	"compaction-cut": { facts: CompactionCutFacts; plan: CompactionCutPlan };
	"tool-abort": { facts: ToolAbortFacts; plan: ToolAbortPlan };
	"bash-plan": { facts: BashPlanFacts; plan: BashPlan };
}

export type ModelPlanKind = keyof ModelPlanKinds;

export interface ModelPlanner {
	/** Decides one plan from its facts. Throws when the facts are not valid for the kind. */
	plan<K extends ModelPlanKind>(kind: K, facts: ModelPlanKinds[K]["facts"]): ModelPlanKinds[K]["plan"];
}

export class ModelPlannerMissingError extends Error {
	constructor(kind: string) {
		super(
			`No model planner is registered, so the ${kind} policy cannot be decided. The app registers the Rust planner at startup (the addon is built with \`yarn build:rust\`); a program that uses packages/ai alone calls setModelPlanner first.`,
		);
		this.name = "ModelPlannerMissingError";
	}
}

// Shared through the global registry so a second copy of this module (source and bundle) sees the same planner.
const SLOT = Symbol.for("octocode.ai.modelPlanner");
const slots = globalThis as unknown as { [SLOT]?: ModelPlanner };

/** Registers the planner every adapter uses; `undefined` removes it. */
export function setModelPlanner(planner: ModelPlanner | undefined): void {
	slots[SLOT] = planner;
}

export function getModelPlanner(): ModelPlanner | undefined {
	return slots[SLOT];
}

/** Decides one plan with the registered planner; throws `ModelPlannerMissingError` without one. */
export function planModel<K extends ModelPlanKind>(
	kind: K,
	facts: ModelPlanKinds[K]["facts"],
): ModelPlanKinds[K]["plan"] {
	const planner = slots[SLOT];
	if (!planner) throw new ModelPlannerMissingError(kind);
	return planner.plan(kind, facts);
}

/** One bash run-plan decision (`planModel("bash-plan", …)`): the plan echoes the facts' `op`. */
export function planBash<Op extends BashPlanFacts["op"]>(facts: Extract<BashPlanFacts, { op: Op }>): BashPlanOf<Op> {
	return planModel("bash-plan", facts) as BashPlanOf<Op>;
}
