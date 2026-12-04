import type { FeatureContext, ToolCallEvent, ToolCallEventResult } from "../../core/features/index.ts";
import type { AskReason } from "./mode.ts";
import type { SourceGrant } from "./request.ts";
import { planModel } from "@octocodeai/octocode-ai";

/**
 * The order in which a tool call is judged: two ordered, named step tables. The first step that decides wins; a step
 * that does not decide lets the next one run. Nothing else sets the order within the pipeline: `tool-gates.ts` and
 * `gate.ts` only supply each step's body, by name, and the compiler refuses a table entry without one. No domain blocks a
 * call from its own `tool_call` handler: the only other one, `turn.ts`'s, observes and never decides.
 */

/** A gate's result: a block, or an `ask` a later gate turns into a question (PreToolUse `permissionDecision: "ask"`). */
/**
 * `ask` is a step's request for a person's yes: a hook's per-call ask unless the step names its own `askReason`, with
 * an `askGrant` a yes can remember for the session.
 */
export type GateVerdict = ToolCallEventResult & {
	ask?: string;
	askReason?: AskReason;
	askGrant?: SourceGrant;
	rewritten?: true;
};

export type Gate = (event: ToolCallEvent, ctx: FeatureContext, prior?: GateVerdict) => Promise<GateVerdict | undefined>;

/** How a call reaches the gate: the model's own `tool_call`, or an `mcp_tool` hook's call (`hooks/mcp-gate.ts`). */
export type JudgeEntry = "tool" | "hook";

/**
 * Table 1, the `tool_call` pipeline: its order is the Rust `gate-steps` decision
 * (`crates/octocode-core-ai/src/policy/gate_steps.rs`, which explains each step). `audited` steps record their refusal
 * in `Permission.refused`; the hook entry runs only the steps it lists for `hook`; a call a step rewrote runs the
 * plan's `recheck` steps again.
 */
export type GateStepName =
	| "loop"
	| "plan-mode"
	| "git-state"
	| "reservation"
	| "metadata"
	| "pre-tool-use"
	| "plan-recheck"
	| "permission";

export interface GateStep {
	name: GateStepName;
	audited: boolean;
}

const plans = new Map<JudgeEntry, { steps: GateStep[]; recheck: ("invariants" | "loop")[] }>();

/** The steps a call from `entry` runs, in order, and what a rewritten call runs again. */
export function gateSteps(entry: JudgeEntry): { steps: GateStep[]; recheck: ("invariants" | "loop")[] } {
	let plan = plans.get(entry);
	if (!plan) {
		const decided = planModel("gate-steps", { entry });
		plan = { steps: decided.steps as GateStep[], recheck: decided.recheck };
		plans.set(entry, plan);
	}
	return plan;
}

/** A step's body; `git-state` is undefined for an isolated subagent and for a main session that cannot tell about peers, which skip the step. */
export type GateStepBodies = { [N in GateStepName]: N extends "git-state" ? Gate | undefined : Gate };

interface JudgeOptions {
	/** Records a refusal by a step flagged `audited`. */
	audited: (gate: Gate) => Gate;
	/** The invariants (steps 2-5), run again for a command a hook rewrote. */
	invariants: Gate;
}

/** Runs table 1 for `entry`: the first block wins; a PreToolUse `ask` reaches the later steps as `prior`. */
export async function judge(
	entry: JudgeEntry,
	bodies: GateStepBodies,
	event: ToolCallEvent,
	ctx: FeatureContext,
	options: JudgeOptions,
): Promise<GateVerdict | undefined> {
	let prior: GateVerdict | undefined;
	const { steps, recheck } = gateSteps(entry);
	for (const step of steps) {
		const body = bodies[step.name];
		if (!body) continue;
		const verdict = await (step.audited ? options.audited(body) : body)(event, ctx, prior);
		if (verdict?.block || verdict?.defer) return verdict;
		if (verdict?.rewritten) {
			let reserved: GateVerdict | undefined;
			for (const again of recheck) {
				const checked = await options.audited(again === "loop" ? bodies.loop : options.invariants)(event, ctx);
				if (checked?.block || checked?.defer) return checked;
				if (again === "invariants") reserved = checked;
			}
			const reservedAsk =
				typeof reserved?.ask === "string" ? reserved.ask : reserved?.ask ? "Confirm git state change" : undefined;
			const ask = [reservedAsk, verdict.ask].filter(Boolean).join("\n");
			prior = ask
				? {
						ask,
						askReason: verdict.askReason ?? reserved?.askReason,
						askGrant: verdict.ask ? verdict.askGrant : reserved?.askGrant,
					}
				: undefined;
			continue;
		}
		if (verdict?.ask) prior = { ask: verdict.ask, askReason: verdict.askReason, askGrant: verdict.askGrant };
	}
	return undefined;
}

/**
 * Table 2, inside the permission step: what the permission gate decides, in order. A step either decides (a block, or an
 * allow that skips the dialog) or only fills in what a later step reads. The current order, kept as it was:
 *
 *  1. source-projection  a call whose input cannot be projected for source policy and is `unsupported` there: block
 *  2. role               a read-only role or an isolated child may not change what it was refused: block, in every mode
 *  3. classify           the call's effect class (a browser/upload request, else `classify`; PowerShell parsed first)
 *  4. landing            a `bash` git call that reaches the protected branch becomes `worktree.merge`
 *  5. provenance         the tripwire for text an untrusted source supplied
 *  6. reasons            provenance and a hook's `ask` tighten the call's effect into one request
 *  7. no-effect          no request and no source policy: allow, nothing to ask
 *  8. source-policy-file a `file` call with no request is judged by source policy alone: deny/unsupported block, else allow
 *  9. check              `Permission.check`: the mode, the record and the user's answer
 *
 * Steps 1-2 refuse before any dialog. Steps 3-6 only build the request; 7, 8 and 9 decide, and 9 always does.
 */
export const PERMISSION_STEPS = [
	"source-projection",
	"role",
	"classify",
	"landing",
	"provenance",
	"reasons",
	"no-effect",
	"source-policy-file",
	"check",
] as const;

type PermissionStepName = (typeof PERMISSION_STEPS)[number];

/** A step's decision: the gate's result, which may be `undefined` (allow). A step that does not decide returns nothing. */
export interface Decision {
	result: ToolCallEventResult | undefined;
}

export type PermissionStepBodies<S> = Record<
	PermissionStepName,
	(state: S) => Promise<Decision | void> | Decision | void
>;

/** Runs table 2: the first step that decides wins. */
export async function runPermissionSteps<S>(
	bodies: PermissionStepBodies<S>,
	state: S,
): Promise<ToolCallEventResult | undefined> {
	for (const name of PERMISSION_STEPS) {
		const decision = await bodies[name](state);
		if (decision) return decision.result;
	}
	throw new Error("No permission step decided the call");
}
