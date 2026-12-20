import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import type { FeatureContext } from "../../core/features/index.ts";
import type { StatusTone } from "../../core/footer-data-provider.ts";
import { notify } from "../shared/commands.ts";
import { type QueuedWork, RunningWork, type WorkRow, workCounts } from "../shared/running-work.ts";
import { terminalMainMark } from "../shared/entity.ts";
import { STATUS } from "../shared/status.ts";
import { type ChecklistStore, createChecklistStore } from "../shared/checklist.ts";
import { createLiveAgentsStore, type LiveAgentsStore, publishLiveAgents } from "../shared/team-spend.ts";
import { refreshLiveMembers, unlistedSubagents, WaveChecklist } from "./panel/checklist.ts";
import { FINISHED_MS, safe } from "./panel/compact.ts";
import { createPanelWidgetFactory } from "./panel/component.ts";
import { FinishedTracker } from "./panel/finished.ts";
import { ActivityHold } from "./panel/hold.ts";
import { widgetLines } from "./panel/layout.ts";
import { teamMarks } from "./panel/marks.ts";
import { type Moving, PanelMotion } from "./panel/motion.ts";
import { buildStructuredWidget } from "./panel/structured.ts";
import { nextMinuteDelay } from "./panel/work.ts";
import { TeamOutage } from "./panel/outage.ts";
import { withEndpoints } from "./endpoint.ts";
import { trafficRow } from "./panel/traffic.ts";
import type { Team } from "./session.ts";

export { trafficRow, widgetLines };

/** The panel widget's key. The widget is static text only: its rows are pure in (members, width, now), so repainting never moves the transcript. */
const WIDGET_KEY = "octocode-agents";

/** Modes whose host renders the below-editor `octocode-agents` widget. */
const drawsWidget = (ctx: FeatureContext): boolean => ctx.mode === "tui" || ctx.mode === "terminal-client";

/** Syncs the below-editor `octocode-agents` widget, running-work rows, and footer status with the team ticker. */
export class AgentsView {
	private unwatch: (() => void) | undefined;
	private members: Member[] = [];
	private traffic: Traffic[] = [];
	private readonly finished: FinishedTracker;
	/** The activity lines as drawn: a thought held briefly, a running bash command kept until the next tool. */
	private readonly hold = new ActivityHold();
	/** Says a team database failure and its recovery in the messages list; the footer keeps only the short state. */
	private readonly outage = new TeamOutage();
	private shown = false;
	/** Agents whose detail line is open (a left click on any of their rows toggles it). */
	private readonly expanded = new Set<string>();
	/** Last footer text sent: an unchanged one is not sent again on every tick. */
	private status: string | undefined;
	private render: (() => void) | undefined;
	/** Bumped whenever the roster, traffic, work rows or open details change: a frame with the same stamp reuses its rows. */
	private revision = 0;
	/** Repaints once a second on the animation clock while an agent works or any work row runs, and not otherwise. */
	private readonly motion = new PanelMotion(
		(now) => [
			...teamMarks(this.members, this.traffic, this.team.id, this.finished.finished, now),
			// Running work counts too: its second clock shows it is alive while the main agent idles.
			...this.workItems()
				.filter((row) => !row.mark)
				.map((): Moving => ({ state: "running" })),
		],
		() => {
			if (
				!this.team.ticking &&
				(this.liveIds.size > 0 || this.work.background().length > 0 || this.work.foreground().length > 0)
			) {
				this.team.poll();
			}
			this.render?.();
		},
		// With no row running, work that still has a clock repaints once a minute, on the oldest row's boundary.
		(now) => nextMinuteDelay(this.workItems(), now),
		() => this.ctx?.mode !== "terminal-client",
	);
	/** This session's live subagents as of the last team read. */
	private liveIds = new Set<string>();
	/** Live team rows from the latest successful refresh, used when unlisted work changes between polls. */
	private liveSnapshot: Member[] = [];
	/** The footer's typed counts last sent. */
	private runningStatus: string | undefined;
	private unwork: (() => void) | undefined;
	private ctx: FeatureContext | undefined;
	/** True while `paint` runs: the count it publishes must not start a second paint. */
	private painting = false;

	private readonly team: Team;
	private readonly work: RunningWork;
	/** Where this session's footer reads the live descendants it adds to `Σ` (`liveAgentsOf` the session's setup). */
	private readonly live: LiveAgentsStore;
	/** Publishes live, unlisted and wave-retained finished subagents to the working-line checklist. */
	private readonly waveChecklist: WaveChecklist;

	constructor(
		team: Team,
		work: RunningWork = new RunningWork(),
		live: LiveAgentsStore = createLiveAgentsStore(),
		checklist: ChecklistStore = createChecklistStore(),
	) {
		this.team = team;
		this.work = work;
		this.live = live;
		this.finished = new FinishedTracker((id) => team.approvals?.endOf(id));
		this.waveChecklist = new WaveChecklist(checklist, this.finished, (id) => team.approvals?.endOf(id));
	}

	start(ctx: FeatureContext): void {
		if (!ctx.hasUI) return;
		this.stop(ctx);
		this.ctx = ctx;
		this.showRunning(ctx);
		this.publishChecklist(Date.now());
		this.unwork = this.work.subscribe(() => {
			this.team.wake?.();
			// The paint in progress publishes the count it just changed and renders once itself.
			if (this.painting) return;
			this.showRunning(ctx);
			// A change of work mounts or repaints the widget now; without a widget, publish unlisted subagent changes directly.
			if (drawsWidget(ctx)) this.paint(ctx, true);
			else this.publishChecklist(Date.now());
		});
		// A terminal widget: RPC/json/print clients ignore component factories, so there the ticker only keeps the live agents and the footer count.
		if (!drawsWidget(ctx)) {
			this.unwatch = this.team.watch(() => this.track(ctx));
			return;
		}
		this.unwatch = this.team.watch(() => this.paint(ctx));
	}

	/** Without a widget: follows the team's live agents for the footer count. */
	private track(ctx: FeatureContext): void {
		const { members, error, retrying } = this.team.view;
		this.members = members;
		this.refreshLive(error);
		this.showRunning(ctx);
		// No widget names this session or shows the outage, so the footer's team status does (as `paint` does with none).
		if (error) this.setStatus(ctx, retrying ? "team retrying" : "team off", retrying ? "warning" : "error");
		else this.setStatus(ctx, this.team.id ? `${terminalMainMark()} ${safe(this.team.id, 64)}` : undefined, "muted");
	}

	/** Marks the start of a foreground turn: clears finished subagents from a completed prior wave when no subagent is running. */
	noteTurnStart(): void {
		const active = this.liveIds.size > 0 || this.unlisted().length > 0;
		this.waveChecklist.noteTurnStart(active, this.team.id, () => this.publishChecklist(Date.now()));
	}

	/** Marks the end of a foreground turn. */
	noteTurnEnd(): void {
		this.waveChecklist.noteTurnEnd(() => this.publishChecklist(Date.now()));
	}

	private publishChecklist(now: number): void {
		this.waveChecklist.publish(this.liveSnapshot, this.unlisted(), now);
	}

	/** This session's live agents: a finished parent still links its running children, as the roster draws them. */
	private refreshLive(error: unknown): Member[] {
		const now = Date.now();
		const live = refreshLiveMembers(this.members, this.team.id, this.finished, this.live, this.ctx, error, now);
		this.liveSnapshot = live;
		this.liveIds = new Set(live.map((member) => member.id));
		if (!error) this.publishChecklist(now);
		return live;
	}

	/** The background subagents this session runs now: one without a team row yet (queued, starting, team off) still shows. */
	setBackground(names: readonly string[]): void {
		this.forgetStarted(this.work.background(), names);
		// The work store tells its listeners, this view among them, so the footer and the tab title follow one list.
		this.work.setBackground(names);
	}

	/** The foreground subagents this session waits on: one without a team row still counts in the footer. */
	setForeground(names: readonly string[]): void {
		this.forgetStarted(this.work.foreground(), names);
		this.work.setForeground(names);
	}

	/** A child that starts running again (resumed after it stopped) is no longer a finished row: its old end would hide it. */
	private forgetStarted(before: readonly string[], names: readonly string[]): void {
		const restarted = names.filter((name) => !before.includes(name));
		this.finished.forget(restarted);
		this.waveChecklist.forget(restarted);
	}

	/** Rows for children that ended with the previous process of a resumed session (`FinishedTracker.restore`). */
	restoreFinished(ended: Parameters<FinishedTracker["restore"]>[0]): void {
		const now = Date.now();
		this.finished.restore(ended, now);
		this.waveChecklist.restore(ended, now);
		this.publishChecklist(now);
	}

	setQueued(rows: readonly QueuedWork[]): void {
		this.work.setQueued(rows);
	}

	/** Background subagents with no live team row: the rows the work block draws for them. */
	private unlisted(): WorkRow[] {
		return unlistedSubagents(this.work, this.liveIds, this.finished);
	}

	/** Every row of running work outside the team's tree. */
	private workItems(): WorkRow[] {
		return [...this.unlisted(), ...this.work.all()];
	}

	/** The footer's typed counts: live subagents (and unlisted background ones), bash jobs, timers. */
	private showRunning(ctx: FeatureContext, teamShown = false): void {
		const agents = this.liveIds.size + this.unlisted().filter((row) => !row.mark).length;
		// The tab title counts the same agents.
		this.work.setAgents(agents);
		// The panel's root row already counts the agents it lists.
		const text =
			workCounts(teamShown ? 0 : agents, this.work.all(), this.work.queued().length, Date.now()) || undefined;
		if (text === this.runningStatus) return;
		this.runningStatus = text;
		try {
			ctx.ui.setStatus(STATUS.running, text, "accent");
		} catch {
			// The session was replaced.
		}
	}

	stop(ctx?: FeatureContext): void {
		this.unwatch?.();
		this.unwatch = undefined;
		this.unwork?.();
		this.unwork = undefined;
		this.motion.dispose();
		this.ctx = undefined;
		this.liveIds = new Set();
		this.liveSnapshot = [];
		this.waveChecklist.reset();
		publishLiveAgents(this.live, []);
		this.work.setAgents(undefined);
		if (ctx && this.runningStatus !== undefined) {
			this.runningStatus = undefined;
			try {
				ctx.ui.setStatus(STATUS.running, undefined);
			} catch {
				// The session was replaced.
			}
		}
		if (ctx && (this.shown || this.status !== undefined)) this.clear(ctx);
		this.render = undefined;
		this.revision++;
		this.members = [];
		this.traffic = [];
		this.finished.clear();
		this.hold.clear();
		this.expanded.clear();
		this.outage.reset();
	}

	private setStatus(ctx: FeatureContext, text: string | undefined, tone?: StatusTone): void {
		const shown = text === undefined ? undefined : `${tone ?? ""}\0${text}`;
		if (shown === this.status) return;
		this.status = shown;
		ctx.ui.setStatus(STATUS.team, text, tone);
	}

	private clear(ctx: FeatureContext): void {
		this.shown = false;
		this.motion.dispose();
		this.status = undefined;
		try {
			if (ctx.ui.setStatusWidgets) ctx.ui.setStatusWidgets({ agents: null });
			else ctx.ui.setWidget(WIDGET_KEY, undefined);
			ctx.ui.setStatus(STATUS.team, undefined);
		} catch {
			// The session was replaced.
		}
	}

	/** Mounts the widget when it is not shown; true when this call mounted it. */
	private mount(ctx: FeatureContext): boolean {
		if (this.shown) return false;
		this.shown = true;
		ctx.ui.setWidget(
			WIDGET_KEY,
			createPanelWidgetFactory(
				ctx,
				{
					teamId: this.team.id,
					members: () => this.members,
					traffic: () => this.traffic,
					finished: () => this.finished.finished,
					workItems: () => this.workItems(),
					holdApply: (members, now) => this.hold.apply(members, now),
					revision: () => this.revision,
					bumpRevision: () => {
						this.revision++;
					},
					motionPrecise: () => this.motion.precise,
					expanded: this.expanded,
				},
				(fn) => {
					this.render = fn;
				},
			),
			{ placement: "belowEditor" },
		);
		return true;
	}

	/** `force`: the work rows changed, so repaint even when the team shows nothing new. */
	private paint(ctx: FeatureContext, force = false): void {
		this.painting = true;
		try {
			const { members, traffic, error, retrying } = this.team.view;
			const said = this.outage.next(error, retrying);
			if (said) notify(ctx.ui, said.text, said.level);
			this.members = members;
			this.revision++;
			const self = this.team.id;
			const root = members.find((member) => member.id === self)?.checkout;
			// Each message names its recipients with role and marks (live members only: the panel never reads the database).
			this.traffic = traffic.map((message) => withEndpoints(message, { members, ...(root ? { root } : {}) }));
			// The same liveness filter as widgetLines: a widget with no rows is never mounted.
			const now = Date.now();
			const live = this.refreshLive(error);
			const teamVisible = live.length > 0 || this.finished.finished.some((entry) => now - entry.at <= FINISHED_MS);
			const hasWork = this.workItems().length > 0;
			this.showRunning(ctx, teamVisible);
			if (error) {
				// A foreign database turns the team off for this session; a locked one is retried on the next tick.
				// Either way the widget keeps its state, and mounts once a read succeeds. The footer shows the state; the
				// error itself went to the messages list above. Running work that needs no team still shows.
				this.setStatus(ctx, retrying ? "team retrying" : "team off", retrying ? "warning" : "error");
				if (hasWork) {
					if (ctx.ui.setStatusWidgets) {
						this.shown = true;
						ctx.ui.setStatusWidgets({
							agents: buildStructuredWidget(
								this.hold.apply(this.members, now),
								this.workItems(),
								this.team.id,
								this.traffic,
								this.finished.finished,
								now,
							),
						});
					} else if (this.mount(ctx)) {
						this.render?.();
					}
				}
				return;
			}
			const named = self ? `${terminalMainMark()} ${safe(self, 64)}` : undefined;
			if (!teamVisible && !hasWork) {
				if (this.shown) this.clear(ctx);
				this.setStatus(ctx, named, "muted");
				return;
			}
			// The panel's root row names this session; the footer would repeat it.
			this.setStatus(ctx, undefined);
			if (ctx.ui.setStatusWidgets) {
				this.shown = true;
				this.motion.dispose();
				ctx.ui.setStatusWidgets({
					agents: buildStructuredWidget(
						this.hold.apply(this.members, now),
						this.workItems(),
						this.team.id,
						this.traffic,
						this.finished.finished,
						now,
					),
				});
				return;
			}
			const mounted = this.mount(ctx);
			// The team's rows repaint with its one-second read; work-only rows repaint when their owner says so.
			this.motion.sync();
			if (teamVisible || force || mounted) this.render?.();
		} catch {
			// The session was replaced while painting.
		} finally {
			this.painting = false;
		}
	}
}
