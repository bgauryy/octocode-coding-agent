import { agentTaskDisplay, registerAgentMessageRenderer } from "./display.ts";
import { desktopAvailable } from "../../../../mcp/src/api.ts";
import type { RunDetails } from "./run-types.ts";
import type { FeatureSetup, FeatureContext } from "../../core/features/index.ts";
import type { Permission } from "../permission/ask.ts";
import { type Subcommand, notify } from "../shared/commands.ts";
import { timedTool } from "../render/rows.ts";
import { isStaleSessionError, modelLookup, settleWithin } from "../shared/util.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { sessionChildren } from "../child-sessions/session-children.ts";
import { agentCacheText } from "./agent-cache.ts";
import { UserQuestions } from "../team/asks.ts";
import { runningWorkOf } from "../shared/running-work.ts";
import { checklistOf } from "../shared/checklist.ts";
import { liveAgentsOf } from "../shared/team-spend.ts";
import { agentTallyOf } from "../shared/agent-tally.ts";
import { MergeReady } from "./merge-ready.ts";
import { AgentsView } from "../team/panel.ts";
import type { Team } from "../team/session.ts";
import { RunningBudgets } from "./budget.ts";
import { type AgentRuns, maxPoolSubagents, type Run, Slots, type SwarmLimits, swarmLimits } from "./claim.ts";
import { agentsCommand, stopBackground } from "./command.ts";
import { defaultSubagentRouter } from "./executor.ts";
import { ReadReports, scratchRoot, sweepScratch } from "./handoff/scratch.ts";
import { ReportQueue } from "./handoff.ts";
import { heldReports, ReportGroups } from "./report-groups.ts";
import { LateReports } from "./late.ts";
import { Lingering } from "./linger.ts";
import { createLingeringReviver } from "./linger-revive.ts";
import { GraphWake } from "./graph-wake.ts";
import { GraphWatch, linkedWhileWorking } from "./graph-watch.ts";
import { ChainQueue } from "./chain.ts";
import { PrerequisiteGate } from "./prerequisites.ts";
import { AGENT_CHAIN_CHANNEL, BACKLOG_ENDED_CHANNEL, type BacklogEnded } from "../shared/agent-chain.ts";
import { GRAPH_NOTICE_TYPE } from "../shared/messages.ts";
import { boardFollower, gateHost } from "./gate-host.ts";
import { type Backlog, openBacklog } from "../backlog/context.ts";
import { SUBAGENT_STOP_GRACE_MS } from "./process/outcome.ts";
import type { ChildSession } from "./process/session.ts";
import type { AgentProfile } from "./profiles.ts";
import type { RelayHost } from "./relay.ts";
import { renderAgentCall, renderAgentResult } from "./render.ts";
import { registerIdleItems } from "./idle-items.ts";
import { sendGraphNotice } from "../wake/senders.ts";
import { startNotices } from "./start-notices.ts";
import { agentToolSpec } from "../native/tools/agent/spec.ts";
import type { Runners } from "./runner-port.ts";
import { FORK_NOTE_TYPE, forkNote, resumedChildren } from "./children.ts";
import { discardByAgent, type MergeResult, mergeChild } from "./merge-child.ts";
import type { Handoff } from "../team/tools/hand.ts";
import { type ChildContext, contextOf, handItemWhenReady } from "./hand-item.ts";
import { HandedItems, servedItems } from "./handed-items.ts";
import { CHILD_EXPOSURE_EVENT, type ChildExposure } from "../permission/provenance/exposure.ts";
import { PERMISSION_STOP } from "./report-text.ts";
import { messageResumer } from "./message-resume.ts";
import { spawnAgent } from "./spawn.ts";
import { taskParams } from "./task-fields.ts";
import type { SpawnEnv } from "./spawn-env.ts";
import { recordRun } from "./tracking.ts";
import type { QaReviewer } from "../backlog/qa-gate.ts";
import { qaReviewer } from "./qa-review.ts";

/** What the rest of the feature may do with the subagents this session started. */
export interface AgentControl {
	review: QaReviewer;
	stop(id: string, by: string): string | undefined;
	settle(): Promise<unknown>;
	nextReport(): Promise<unknown>;
	/** `discard`: delete the child's unmerged change instead, after the user allows it. */
	merge(id: string, ctx: FeatureContext, signal?: AbortSignal, discard?: boolean): Promise<MergeResult>;
	budgets: RunningBudgets;
	queued(): string[];
	background(): number;
	running(): string[];
	serving(): Iterable<readonly [string, string]>;
	handItem(child: string, ref: string, ctx: FeatureContext): Promise<Handoff>;
	context(id: string): ChildContext | undefined;
	/** The agents this session started with their lifecycle and prompt cache state, for `coordinate list`. */
	cache(ctx: FeatureContext): string;
	stopAll(reason?: string): Promise<void>;
	parked: typeof Lingering.parkedChildren;
	command: Subcommand;
}

/** A note to the model that starts no turn, so its send settles at once: awaited, a failure reaches the bus's error report. */
const NOTE_SEND = { triggerTurn: false } as const;
/** Shutdown's wait for stopped background subagents: past the SIGTERM grace, after which they are killed. */
const SHUTDOWN_WAIT_MS = SUBAGENT_STOP_GRACE_MS + 1_000;
/** What the `agent` tool needs from the session that composes it. */
interface AgentToolOptions {
	/** The session's agent profiles, read at each call. */
	profiles: () => Map<string, AgentProfile>;
	team: Team;
	permission: Permission;
	/** Why each refused profile file was refused, by profile name, so an unknown profile's error names the cause. */
	refused?: () => ReadonlyMap<string, string>;
	/** Where the tool is declared (the `agent` tool's mode collector); `api.tools.register` by default. */
	registerTool?: FeatureSetup["tools"]["register"];
	/** Vendor CLIs that run `agent` tasks over ACP. */
	runners?: Runners;
	limits?: SwarmLimits; // Default: the environment's, read at session start.
}

export function registerAgentTool(api: FeatureSetup, options: AgentToolOptions): AgentControl {
	const { profiles: getProfiles, team, permission, refused: getRefused, runners } = options;
	const registerTool = options.registerTool ?? ((tool) => api.tools.register(tool));
	const limits = options.limits ?? swarmLimits(process.env, undefined, api.settings?.maxPoolAtLoad);
	registerAgentMessageRenderer(api); // Per registration: a replaced session starts clean.
	const panel = new AgentsView(team, runningWorkOf(api), liveAgentsOf(api), checklistOf(api));
	const budgets = new RunningBudgets();
	/** The one limit of pooled runs: the slot lane below waits on it and the runtime is started with it. */
	const poolLimit = () =>
		limits.maxPoolSubagents ?? maxPoolSubagents(process.env, api.settings.get().subagents?.maxPool);
	let current: FeatureContext | undefined; // The current session, for graph wakes and the graph watch.
	let backlog: Backlog | undefined;
	const board = () => (backlog ??= current ? openBacklog(current, { isSubagent: false }) : undefined);
	const mergeReady = new MergeReady(agentTallyOf(api), () => current);
	/** The merge-ready bookkeeping runs beside the session: a failure is said once, never thrown into the run's end. */
	const notifyFailure = (error: unknown) => {
		if (!current?.hasUI || isStaleSessionError(error)) return;
		notify(current.ui, `The merge-ready check stopped: ${errorMessage(error)}`, "warning");
	};
	const items = new Map<string, string>(); // The backlog item each child works on, by child id (`AgentRuns.items`).
	const runs: AgentRuns = {
		api,
		team,
		background: new Map(),
		claimedBackground: new Set(),
		foreground: new Map(),
		live: new Map(),
		// A report goes out at once unless a sibling of its own step is about to join it (`report-groups.ts`).
		reports: new ReportQueue(api, (q) => heldReports(runs.groups, q), items),
		groups: new ReportGroups(),
		read: new ReadReports(),
		running: new Map(),
		items,
		handed: new HandedItems(),
		slots: new Slots(() => limits.maxSubagents, poolLimit),
		limits,
		session: 0,
		changed: () => {
			panel.setBackground([...runs.background.keys()]);
			const bg = (id: string) => runs.background.has(id) || runs.claimedBackground?.has(id);
			panel.setForeground([...runs.running.keys()].filter((id) => !bg(id)));
		},
		ended: (id, end) => {
			team.approvals.noteEnd(id, end);
			void mergeReady.ended(id, end.outcome).catch((error: unknown) => notifyFailure(error));
		},
		graph: new GraphWake(
			(content) => void sendGraphNotice(api, GRAPH_NOTICE_TYPE, content),
			() => {
				try {
					return current?.isIdle() ?? true;
				} catch {
					// The session was replaced: nothing runs in it.
					return true;
				}
			},
			team.wakePace,
		),
	};
	const follower = boardFollower(board);
	// The prerequisites of queued children: items read from the backlog on each event, agents from the lifecycle channel and the parent's own record of each run's end.
	runs.chain = new ChainQueue(
		new PrerequisiteGate(
			gateHost({
				api,
				follower,
				board,
				session: () => current?.sessionManager.getSessionId(),
				ownRunning: (id) => runs.running.has(id),
			}),
		),
		(notice) => api.channels.emit(AGENT_CHAIN_CHANNEL, notice),
	);
	runs.chain.watch(() => panel.setQueued(runs.chain!.work(runs.items)));
	// The coordinator's own backlog write completed an item: queued children waiting on it start now, and its result names
	// no ready item they will start (`backlog/ended-signal.ts`).
	api.channels.on(BACKLOG_ENDED_CHANNEL, (value) => {
		for (const ref of runs.chain?.items() ?? []) (value as BacklogEnded).queued.add(ref);
		runs.chain?.gate.refresh();
	});
	const watch = new GraphWatch({
		queued: () => runs.chain?.items() ?? new Set(),
		backlog: board,
		linked: (ref) => linkedWhileWorking(runs.items, (id) => runs.running.has(id) || runs.background.has(id), ref),
		tell: (notice) => runs.graph?.tell(notice),
		subscribe: (poke) => follower.subscribe(poke),
	});
	const { background } = runs;
	api.bus.on("tool_result", async (event, ctx) => {
		if (!event.isError && background.size > 0) runs.read.observe(event.toolName, event.input, ctx.cwd, event.details);
		return undefined;
	});
	const questions = new UserQuestions();
	const overlapWarned = new Set<string>(); // Live agent and goal pairs the launch result named (`team/overlap.ts`): once each.
	api.bus.on("tool_execution_start", async (e) => void (e.toolName === "askUser" && questions.begin(e.toolCallId)));
	api.bus.on("tool_execution_end", async (e) => void (e.toolName === "askUser" && questions.end(e.toolCallId)));
	/** Runs `work` and, once it ends, records the run's session file and its questions to this session's agent. */
	const record = <T>(run: Run, details: RunDetails, session: ChildSession, work: Promise<T>): Promise<T> =>
		recordRun(
			details,
			session,
			() =>
				run.identity.parentId
					? questions.mark(team.asks(run.identity.id, run.identity.parentId, details.startedAt))
					: [],
			work,
		);
	let launching = new AbortController();
	const cancelLaunches = () => {
		launching.abort();
		launching = new AbortController();
	};
	/** The caller's signal joined with the one a permission change or shutdown aborts. */
	const withLaunch = (signal?: AbortSignal) =>
		signal ? AbortSignal.any([signal, launching.signal]) : launching.signal;
	const relayHost = (ctx: Pick<FeatureContext, "hasUI" | "ui">): RelayHost => ({
		permission,
		exposure: (child, exposed) => api.channels.emit(CHILD_EXPOSURE_EVENT, { child, exposed } satisfies ChildExposure),
		vouch: (id, secret) => team.vouch(id, secret),
		awaitingApproval: (id, waiting) => team.awaitingApproval(id, waiting),
		tell: (notice) => runs.graph?.tell(notice),
		output: (id, at) => team.approvals.noteOutput(id, at),
		idleWait: (id, text) => team.approvals.noteIdleWait(id, text),
		budgets,
		...(ctx.hasUI ? { ui: ctx.ui } : {}),
	});
	// Finished background runs still reachable (OCTOCODE_SUBAGENT_LINGER_SECONDS): a message resumes their saved conversation.
	const lingering: Lingering = new Lingering(
		runs,
		permission,
		withLaunch,
		createLingeringReviver({ runs, record, relayHost, getLingering: () => lingering }),
		getProfiles,
	);
	const late = new LateReports(runs);
	const stopRuns = async (by: string): Promise<void> => {
		for (const id of runs.foreground.keys()) stopBackground(runs.foreground, id, by, "subagent");
		const stopping = [...background].map(([id, entry]) => {
			stopBackground(background, id, by);
			return entry.done;
		});
		await settleWithin(Promise.all(stopping), SHUTDOWN_WAIT_MS);
		runs.reports.flush();
	};
	const stopAll = async (reason?: string) => {
		runs.graph?.stopping(background.keys());
		await stopRuns(reason === "reload" ? "the /reload" : "session shutdown");
	};
	permission.onRevoke(() => {
		cancelLaunches();
		void stopRuns(PERMISSION_STOP);
	});
	api.bus.on("turn_end", async (event) => {
		runs.groups.nextStep();
		if (event.toolResults.length > 0) runs.reports.stepEnded();
		return undefined;
	});
	const stopStalls = registerIdleItems(api, team, runs, lingering);
	api.bus.on("before_agent_start", async () => {
		panel.noteTurnStart();
		runs.graph?.turnStarted();
		runs.groups.nextStep();
		return undefined;
	});
	api.bus.on("agent_start", () => panel.noteTurnStart());
	api.bus.on("agent_end", () => panel.noteTurnEnd());
	api.bus.on("agent_settled", async () => {
		panel.noteTurnEnd();
		runs.reports.retryExhausted();
		// What the coordinator planned this turn: the items that wait, followed until an outside change ends a prerequisite.
		watch.sync();
		await late.take();
	});
	api.bus.on("session_shutdown", async (event, ctx) => {
		cancelLaunches();
		late.stop();
		stopStalls();
		// Reports still waiting in the batch window are saved for the next start, not lost with this runtime.
		runs.reports.persist();
		await stopAll(event.reason);
		overlapWarned.clear();
		runs.graph?.stop();
		watch.stop();
		runs.reports.persist();
		// A child still closing keeps its entry (and its slot) until it exits; its report waits for this session's next start.
		runs.session += 1;
		lingering.close();
		panel.stop(ctx);
	});
	// Worktrees left by a dead process save their changes to the agent's ref before removal.
	api.bus.on("session_start", async (event, ctx) => {
		defaultSubagentRouter().configureSession(api.settings.get().subagents?.engine, poolLimit);
		const forked = event.reason === "fork" ? forkNote(ctx.sessionManager.getEntries()) : undefined;
		const tell = (content: string) =>
			api.session.sendMessage({ customType: FORK_NOTE_TYPE, content, display: false }, NOTE_SEND);
		if (forked) await tell(forked);
		await lingering.reopen(ctx);
		current = ctx;
		void mergeReady.start().catch((error: unknown) => notifyFailure(error));
		backlog = undefined;
		runs.graph?.start();
		watch.sync();
		panel.start(ctx);
		runs.reports.start(
			ctx.sessionManager,
			() => ctx.isIdle(),
			(text) => {
				if (ctx.hasUI) notify(ctx.ui, text, "warning");
			},
			(details, content) => ctx.replaceQueuedMessage(details, content),
		);
		await late.start(ctx.sessionManager.getSessionId());
		if (event.reason === "resume" || event.reason === "startup") {
			const gone = resumedChildren(ctx.sessionManager.getEntries(), runs.reports.pendingIds(), runs.running, team);
			if (gone.note) await tell(gone.note);
			panel.restoreFinished(gone.rows);
		}
		const root = scratchRoot(ctx.cwd);
		setImmediate(() => void sweepScratch(root));
		void startNotices(event, ctx)
			.then((notes) => {
				for (const note of notes) if (ctx.hasUI) notify(ctx.ui, note.text, note.level);
			})
			.catch(() => undefined);
	});
	const spawnEnv: SpawnEnv = {
		api,
		runs,
		permission,
		getProfiles,
		...(getRefused ? { getRefused } : {}),
		lingering,
		overlapWarned,
		withLaunch,
		record,
		relayHost,
		...(runners ? { runners } : {}),
	};
	registerTool(
		timedTool({
			...agentToolSpec(runners?.ids, desktopAvailable(), {
				maxSubagents: limits.maxSubagents,
				maxPoolSubagents: poolLimit(),
			}),
			execute: (id, params, signal, onUpdate, ctx) =>
				spawnAgent(spawnEnv, id, taskParams(params), signal, onUpdate, ctx),
			display: agentTaskDisplay,
			renderCall: renderAgentCall,
			renderResult: renderAgentResult,
		}),
	);
	team.setResumer(messageResumer(spawnEnv), runs.running);
	/** The agents this session started with their lifecycle and prompt cache state (`coordinate list`, `/agents`). */
	const cacheOf = (ctx: FeatureContext): string =>
		agentCacheText({
			running: () => [...runs.running.keys()],
			lingering: () => lingering.windows(),
			children: () => sessionChildren(ctx.sessionManager.getEntries()),
			live: (id) => defaultSubagentRouter().cacheFacts(id),
			find: modelLookup(ctx),
		});
	return {
		// A lingering run has nothing running: stopping it ends its window.
		stop: (id, by) => (lingering.forget(id) ? undefined : stopBackground(background, id, by)),
		// Reports still inside their batching window go out now: a held headless run hands them to its next turn.
		settle: () => Promise.all([...background.values()].map((entry) => entry.done)).then(() => runs.reports.flush()),
		nextReport: () =>
			Promise.race([...background.values()].map((entry) => entry.done)).then(() => runs.reports.flush()),
		merge: (id, ctx, signal, discard) =>
			discard ? discardByAgent(team, permission, id, ctx, signal) : mergeChild(team, permission, id, ctx, signal),
		review: qaReviewer(spawnEnv),
		budgets,
		queued: () => runs.chain?.rows() ?? [],
		background: () => background.size,
		running: () => [...runs.foreground.keys(), ...background.keys()],
		serving: () => [...servedItems(runs)],
		handItem: (child, ref, ctx) => handItemWhenReady(runs, lingering, child, ref, ctx),
		context: (id) => contextOf(runs, id),
		cache: cacheOf,
		stopAll,
		parked: Lingering.parkedChildren,
		command: agentsCommand(
			team,
			background,
			runs.foreground,
			questions,
			(id) => budgets.usage(id),
			cacheOf,
			() => mergeReady.refresh().catch((error: unknown) => notifyFailure(error)),
		),
	};
}
