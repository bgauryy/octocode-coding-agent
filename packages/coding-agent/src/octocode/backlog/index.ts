import type { FeatureSetup, FeatureContext } from "../../core/features/index.ts";
import type { Subcommands } from "../shared/commands.ts";
import { webLauncher } from "../browser/launcher.ts";
import { checklistOf, publishChecklistSteps, tasksToChecklistItems } from "../shared/checklist.ts";
import { STATUS } from "../shared/status.ts";
import { sessionEnded } from "../shared/session-ended.ts";
import { DatabaseFollower } from "../shared/database-follower.ts";
import { type AgentDb, dbStamp, isBusy } from "../../../../db/src/api.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { backlogCommand } from "./command.ts";
import { registerBacklogDigest } from "./digest.ts";
import { type BacklogOptions, type OpenBacklogWeb, openBacklog } from "./context.ts";
import type { CompletionGate } from "./completion-gate.ts";
import type { Holdings } from "./done-guard.ts";
import type { QaReviewer } from "./qa-gate.ts";
import { countsText } from "./format.ts";
import { sessionProgressText } from "./progress.ts";
import { refreshItemTitles } from "./title-lookup.ts";
import { setItemTitles } from "../render/item-titles.ts";
import { registerBacklogPlanTool } from "../native/tools/backlog-plan/tool.ts";
import { registerBacklogTool } from "../native/tools/backlog/tool.ts";
import { sharedWorkspaceWeb } from "./shared-web.ts";
import { releaseOwn, restoreOwn } from "./lifetime.ts";
import { registerTaskEvents } from "./task-events.ts";
import { type BacklogFeed, type PeerWakes, type Reservations, startBacklogFeed } from "./peers.ts";

interface RegisterBacklogOptions extends BacklogOptions {
	openWeb?: OpenBacklogWeb;
	commands: Subcommands;
	/** Opens the HTML page (`/backlog html`); the system's default application unless replaced. */
	open?: (file: string) => Promise<void>;
	/** The paths other live agents reserve: a claim over them wakes the holder. */
	reservations?: Reservations;
	/** Runs the TaskCompleted hooks before an item is completed or closed; a reason refuses the write. */
	completing?: CompletionGate;
	/** What this session still runs, so `done` waits for it (`done-guard.ts`); without it `done` checks only the hooks. */
	holdings?: Holdings;
	/** Reviews an important item before `done` completes it (`qa-gate.ts`); only a session that may move items to the backlog gets one. */
	review?: QaReviewer;
	/** How the peer notifier wakes this session; without it no peer wake is sent. */
	wakes?: PeerWakes;
}

/** What the web commands need of the backlog. */
export interface BacklogWebHooks {
	/** Opens this session's own workspace server (the fallback when the web daemon cannot start); resolves to its address. */
	open: (ctx: FeatureContext, view: "board" | "activity", item?: string) => Promise<string>;
	/** Repaints the footer counts; the web daemon asks for it after an edit on its page. */
	refresh: (ctx: FeatureContext) => void;
}

/**
 * The repository backlog: the `backlog` and `backlogPlan` tools, `/backlog` (registered centrally after
 * `commands` is registered; `/backlog web` runs `/web backlogs` when that is registered) and footer counts with a
 * persistent `/web` hint for backlogs and activity.
 */
export function registerBacklog(api: FeatureSetup, options: RegisterBacklogOptions): BacklogWebHooks {
	const { commands, open, reservations, completing, holdings, wakes, ...backlogOptions } = options;

	let currentContext: FeatureContext | undefined;
	let lastAudit: number | undefined;
	let stopFollowing: (() => void) | undefined;
	let stopRunFollowing: (() => void) | undefined;
	const stopRun = () => {
		stopRunFollowing?.();
		stopRunFollowing = undefined;
	};
	/** The file holding the session's board, known from its start; the machine file before that. */
	let board: AgentDb | undefined;
	const database = () => board ?? sharedAgentDb(backlogOptions.env ?? process.env);
	const follower = new DatabaseFollower(
		() => {
			try {
				return dbStamp(database().file);
			} catch {
				return "unreadable";
			}
		},
		isBusy,
		() => currentContext !== undefined && sessionEnded(currentContext),
	);
	const refresh = (ctx: FeatureContext, changedOnly = false) => {
		currentContext = ctx;
		if (!ctx.hasUI || options.isSubagent) return;
		try {
			const backlog = openBacklog(ctx, backlogOptions);
			const audit = Number(backlog.store.backlogRevision);
			if (changedOnly && audit === lastAudit) return;
			lastAudit = audit;
			refreshItemTitles(backlog.store);
			const text = countsText(backlog.store.counts());
			ctx.ui.setStatus(STATUS.backlog, text || undefined);
			ctx.ui.setStatus(STATUS.steps, sessionProgressText(backlog.store, backlog.session));
			const unfinished = backlog.store.tasks.tracked(backlog.session);
			if (unfinished.length === 0) {
				publishChecklistSteps(checklistOf(api), []);
			} else {
				const hasSession = unfinished.some((task) => task.owner.kind === "session");
				const itemRefs = [
					...new Set(unfinished.flatMap((task) => (task.owner.kind === "item" ? [task.owner.ref] : []))),
				];
				const activeTasks = [
					...(hasSession ? backlog.store.tasks.list({ session: backlog.session }) : []),
					...itemRefs.flatMap((ref) => backlog.store.tasks.list({ item: ref })),
				];
				publishChecklistSteps(checklistOf(api), tasksToChecklistItems(activeTasks));
			}
		} catch {
			// An unreadable agent database (a foreign file) hides the counts; the tool and command report why.
			lastAudit = undefined;
			ctx.ui.setStatus(STATUS.backlog, undefined);
			ctx.ui.setStatus(STATUS.steps, undefined);
			publishChecklistSteps(checklistOf(api), []);
		}
	};

	const launch = webLauncher(api, open);
	const openWeb = options.openWeb ? sharedWorkspaceWeb(options.openWeb, backlogOptions.env) : undefined;
	const openView = async (ctx: FeatureContext, view: "board" | "activity", item?: string) => {
		const backlog = openBacklog(ctx, backlogOptions);
		return launch(
			backlog.store.repo + ":" + backlog.session,
			async () => {
				if (!openWeb)
					throw new Error("The workspace web app is unavailable in this host. Use /backlog tui or /backlog html.");
				return openWeb(ctx, backlog, () => refresh(ctx));
			},
			view,
			item,
		);
	};
	registerBacklogTool(api, { ...backlogOptions, changed: refresh, completing, holdings });
	registerBacklogPlanTool(api, { ...backlogOptions, changed: refresh });
	if (!options.isSubagent)
		commands.add(
			"backlog",
			backlogCommand(api, {
				...backlogOptions,
				...(open ? { open } : {}),
				changed: refresh,
				items: () => (currentContext ? openBacklog(currentContext, backlogOptions).store.list().items : []),
				openView: (ctx) => openView(ctx, "board"),
				web: () => commands.get("web"),
			}),
		);
	if (!options.isSubagent)
		// Claims follow the session: a resume takes back what its exit returned, before the digest and the counts read the board.
		api.bus.on("session_start", async (event, ctx) => {
			if (event.reason !== "startup" && event.reason !== "resume") return;
			try {
				const { store, actor } = openBacklog(ctx, backlogOptions);
				await store.transactionWhenReady(() => restoreOwn(store, actor));
			} catch {
				// An unreadable database restores nothing; the backlog tool reports the cause when asked.
			}
		});
	// Foreign changes and the task line, for subagents too; registered before the digest, so the digest stays the turn's last result.
	let feed: BacklogFeed | undefined;
	const events = registerTaskEvents(api, backlogOptions, () => feed?.fyi());
	if (!options.isSubagent) registerBacklogDigest(api, backlogOptions);
	api.bus.on("session_start", (_event, ctx) => {
		stopFollowing?.();
		stopRun();
		feed?.stop();
		feed = undefined;
		lastAudit = undefined;
		try {
			board = openBacklog(ctx, backlogOptions).store.agent;
		} catch {
			// No board (an unreadable database, a subagent without a parent): the follower watches the machine file.
			board = undefined;
		}
		refresh(ctx);
		// Every main session follows the change feed (hooks, pings), with or without a UI.
		if (!options.isSubagent) feed = startBacklogFeed(api, ctx, backlogOptions, follower, reservations, wakes);
		// The footer repaints while a main session with a UI is open.
		stopFollowing =
			ctx.hasUI && !options.isSubagent
				? follower.subscribe(() => {
						if (currentContext) refresh(currentContext, true);
					})
				: undefined;
	});
	// Every session, subagents included, hears a foreign change to a held item during a run, not only after a tool result.
	api.bus.on("agent_start", (_event, ctx) => {
		stopRun();
		stopRunFollowing = follower.subscribe(() => events.poke(ctx));
	});
	api.bus.on("session_shutdown", async (event, ctx) => {
		stopFollowing?.();
		stopFollowing = undefined;
		stopRun();
		feed?.stop();
		feed = undefined;
		currentContext = undefined;
		board = undefined;
		publishChecklistSteps(checklistOf(api), []);
		// A reload continues this session; any other end returns its claims (a subagent holds none).
		if (options.isSubagent || event.reason === "reload") return;
		setItemTitles(new Map());
		try {
			const { store, actor } = openBacklog(ctx, backlogOptions);
			await store.transactionWhenReady(() => releaseOwn(store, actor));
		} catch {
			// An unreadable database must not hold up quitting; the claims then wait for the start-up sweep.
		}
	});
	// Another session or agent may have changed the board: repaint at the end of every run.
	api.bus.on("agent_end", (_event, ctx) => {
		stopRun();
		refresh(ctx);
	});
	return { open: openView, refresh };
}
