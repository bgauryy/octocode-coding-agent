import type { FeatureContext } from "../../core/features/index.ts";
import { unlessSessionReplaced } from "./session/ended.ts";
import { interactive } from "../shared/interactive.ts";
import { renderPrompt } from "../../core/prompt-template.ts";
import { storedText } from "@octocodeai/octocode-common/sanitize";
import type { Ask } from "./asks.ts";
import type { NoticeWhen } from "./mail.ts";
import type { EditLog } from "./edits.ts";
import { agentName, LINE_MAX } from "./identity.ts";
import type { LeaseKind } from "./lease-key.ts";
import type { Lease, OpenQuestion, SendOptions } from "./model.ts";
import { type EndReason, settleReason } from "./session/end-reason.ts";
import { claimName, joinAtStart } from "./session/membership.ts";
import { endWithParent, namedParent, watchParentProcess } from "./session/parent.ts";
import { isReserved, lockPaths, outsideReservation, reservationText, unlockPaths } from "./session/reservations.ts";
import { repoWideFormat } from "./repo-wide-format.ts";
import { REPO_WIDE_FORMAT_HELD } from "./tools/held-text.ts";
import * as refs from "./session/references.ts";
import { type SendResult, sendMessage } from "./session/send.ts";
import type { TeamView } from "./ticker.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { TeamState } from "./session/state.ts";
import { AGENT_ID_ENV, PARENT_HOLDS_LEASES_ENV } from "./store/env.ts";
import { declareEditing, editingNotice } from "./session/editing-notice.ts";
import { patiently } from "./store/patient.ts";
import { openRunnerBridge } from "./runner-bridge.ts";
import type { RunnerMemberInput } from "./runner-member.ts";
import { wakeGateOf } from "../wake/gate.ts";

/** This process's place in the team: joins, reports what it is doing, holds reservations and delivers messages sent to it. */
export class Team extends TeamState {
	private readonly runnerBridgeIds = new Set<string>();
	/** Restricts an external turn to its own team identity and cooperative mailbox. */
	async runnerBridge(input: RunnerMemberInput) {
		if (this.runnerBridgeIds.has(input.id)) throw new Error(`The runner mailbox ${input.id} is already open.`);
		this.runnerBridgeIds.add(input.id);
		try {
			const bridge = await openRunnerBridge(this.sendHost(), input, (id, secret) => this.vouch(id, secret));
			let closing: Promise<void> | undefined;
			return {
				...bridge,
				close: () =>
					(closing ??= (async () => {
						try {
							await bridge.close();
						} finally {
							this.runnerBridgeIds.delete(input.id);
						}
					})()),
			};
		} catch (error) {
			this.runnerBridgeIds.delete(input.id);
			throw error;
		}
	}
	/** Aborted while an interrupt waits for this agent's run to stop, or a question from its coordinator for its model (`agent_before_settle` waits end early on it). */
	get interrupted(): AbortSignal {
		return AbortSignal.any([this.mail.interrupted, this.mail.asked]);
	}

	/** Bind to the session and join the team: a subagent under the id its parent chose, a main session under the name a resumed session recorded or a new one. */
	start(ctx: FeatureContext, resumeAs?: string): Promise<void> {
		this.stop().catch(() => {
			/* the old row stays (locked or closed database) and ages out; stop() cleared the state */
		});
		this.ctx = ctx;
		this.database.clearProblem();
		this.activity.resetEarly();
		this.watchParent();
		this.name.start(resumeAs);
		return joinAtStart(this.env, () => this.patiently(() => this.join())).finally(() => this.syncPeerSession(true));
	}

	private unboundTold = false;
	/** Auto-binds an interactive session in `communication.sqlite` (or warns once if unbound). */
	private syncPeerSession(warnIfUnbound: boolean): void {
		const session = this.ctx?.sessionManager.getSessionId();
		if (!this.ctx || !interactive(this.ctx, Boolean(this.env[AGENT_ID_ENV])) || !session) return;
		const peers = this.peers.get();
		const name = this.me?.id ?? this.shownName.get() ?? "octocode";
		peers.bindSession({ vendorSession: session, name, cwd: this.ctx.cwd }, undefined, this.env, warnIfUnbound);
		if (warnIfUnbound && !this.unboundTold && peers.unbound(session))
			this.unboundTold = this.mail.notice(renderPrompt("notices/mail/unbound-session.md"));
	}

	/**
	 * A crashed parent's child spends tokens for nobody: once the parent is gone, Octocode's SIGTERM path disposes the session
	 * and exits (ARCHITECTURE: Liveness). Its own unref'd timer, so a child that could not join the team stops too.
	 */
	private watchParent(): void {
		this.stopParentWatch ??= watchParentProcess(this.env, () => {
			this.stopParentWatch?.();
			this.stopParentWatch = undefined;
			endWithParent((reason) => {
				// The process exits next: a removal the lock delays is left to the sweep.
				this.leave(reason).catch(() => {});
			});
		});
	}

	/** Set when the team database is foreign or too new; nothing team-related works until it is fixed. */
	get problem(): string | undefined {
		return this.database.problem;
	}

	/** A name held by no member of the shared database, finished subagent of this session or caller in `inUse` (a subagent not yet in it, or a name another process took first). */
	newName(inUse: Iterable<string> = []): string {
		let live: string[] = [];
		try {
			live = this.database.existing()?.names() ?? [];
		} catch {
			// An unusable database holds no names this process can read; avoid the rest.
		}
		return agentName([...live, ...this.finished.keys(), ...inUse, ...(this.me ? [this.me.id] : [])]);
	}

	/** Join (or refresh) as this process. Idempotent; `goal` replaces the one-line goal (validated by the caller with `checkGoal`, `identity.ts`). */
	join(goal?: string): Member {
		const db = this.database.store(); // throws before the session starts
		const ctx = this.ctx!;
		if (!this.me) {
			this.me = claimName(this.env, db, ctx, goal, (lost) => this.newName(lost), this.name);
			db.edits.adoptUnjoined(this.me.id);
			this.activity.joined(this.me);
			this.shownName.set(this.me.id);
			this.mail.followPeers(this.database.peers(() => this.me?.id));
			this.ticker.sync();
		} else if (goal !== undefined) {
			this.me.goal = storedText(goal, LINE_MAX);
		}
		this.activity.flush(db);
		return this.me;
	}

	/**
	 * Leave the team and release everything held; the database stays open for the next join. State clears first, at once:
	 * a refused removal still rejects, but leaves nothing stale (the row ages out). Another process's write lock delays
	 * the removal on a timer, never on this thread.
	 */
	leave(reason?: EndReason, settled = false, sessionGone = false): Promise<void> {
		this.peers.unbind();
		const me = this.me;
		this.me = undefined;
		this.inRun = false;
		// A disposed session's terminal is not ours to repaint: the title painter reads the session's stale context.
		if (!sessionGone) this.shownName.set(undefined);
		this.ticker.sync();
		this.held.clear();
		const db = this.database.current;
		this.delivery.reset(db, me?.id);
		this.mail.reset();
		// Only a row that still names this process: a name another process holds now is not ours to remove.
		if (!me || !db || settled) return Promise.resolve();
		return patiently(db, () => {
			db.remove(me.id, Date.now(), me, reason);
		});
	}

	/** Leave and let go of the database (session end; the process connection stays open for the next session). */
	stop(sessionGone = false): Promise<void> {
		let leaving = Promise.resolve();
		try {
			leaving = this.leave(undefined, false, sessionGone);
		} finally {
			this.stopParentWatch?.();
			this.stopParentWatch = undefined;
			this.database.release();
			this.peers.close();
			this.ticker.reset();
			this.relays.reset();
			this.finished.clear();
			this.runnerTasks.clear();
			this.vouches.clear();
			this.approvals.clear();
			this.idle.reset();
			this.ctx = undefined;
		}
		return leaving;
	}

	protected abandon(): void {
		this.stop(true).catch(() => {
			/* the row stays (locked or closed database) and ages out; stop() cleared the state */
		});
	}

	/** Call `listener` on every tick with a fresh `view` (shared ticker and cache; watchers never read the database). */
	watch(listener: () => void): () => void {
		return this.ticker.watch(listener);
	}

	/** Refreshes the view and calls the watchers when the database changed since the last read (see `TeamTicker.poll`). */
	poll(): void {
		this.ticker.poll();
	}

	/** The latest snapshot the ticker read (for watchers). */
	get view(): TeamView {
		return this.ticker.view;
	}

	/** Live agents (none when the database cannot be read; `snapshot` says why). */
	members(): Member[] {
		return this.snapshot().members;
	}

	stalled = (): Member[] => this.database.stalled(); // running, but silent for over a minute: shown by `coordinate list`
	/** Live agents and the latest messages between them, from one read. */
	snapshot(): TeamView {
		return this.approvals.overlay(this.database.snapshot());
	}

	/**
	 * Subagent `id` began or stopped waiting for the user's answer to a dialog. Its own process owns its row and cannot see
	 * the dialog, so the parent, who shows it, overlays the line on what it lists (`session/approvals.ts`).
	 */
	awaitingApproval(id: string, waiting: boolean): void {
		this.approvals.set(id, waiting);
	}

	/** The questions `child` sent its `parent` since `since`, with their answers; none when the database cannot be read (a measurement never fails its run). */
	asks(child: string, parent: string, since: number): Ask[] {
		return this.database.asks(child, parent, since);
	}

	/** The questions members read and have not answered, with ids and senders (`coordinate list`, `/agents`). */
	openQuestions(): OpenQuestion[] {
		return this.database.openQuestions();
	}

	/** Closes this session's open questions to `child`: its report answered them (`references.ts`). */
	closeQuestionsTo = (child: string): Promise<void> => refs.closeQuestionsTo(this.sendHost(), child);

	/** Queue a message for the agents `to` resolves to; returns who got it and the message id, or an error text. */
	async send(
		recipient: string | undefined,
		text: string,
		options: SendOptions & { from?: string | undefined; signal?: AbortSignal } = {},
	): Promise<SendResult> {
		return sendMessage(this.sendHost(), recipient, text, options);
	}

	/** Stored message `id` for `requester` (`msg#N`): its sender, a recipient, or the session that started one; else an error. */
	readMessage(id: number, requester: string): refs.StoredMessage | { error: string } {
		return refs.readMessage(this.sendHost(), id, requester);
	}
	/** Delivers stored message `id` from `by` to `to` (an id, role, "parent" or "all") without copying it (`references.ts`). */
	forwardMessage(id: number, by: string, to: string, note?: string, signal?: AbortSignal) {
		return refs.forwardMessage(this.sendHost(), id, by, to, note, signal);
	}
	/** Unanswered `replyRequired` questions agent `agentId` sent to agents other than this session (decision 6). */
	unansweredPeerAsks(agentId: string): number {
		return refs.unansweredPeerAsks(this.sendHost(), agentId);
	}
	/**
	 * Runs a team write the agent asked for (`join`, `leave`, `lock`, `unlock`) without waiting inside SQLite: while
	 * another process holds the database it is tried again after a pause (`store/patient.ts`). Without a usable store
	 * `work` runs as it is, so its own error is the one reported.
	 */
	async patiently<T>(work: () => T, signal?: AbortSignal): Promise<T> {
		const store = (() => {
			try {
				return this.database.store();
			} catch {
				return undefined;
			}
		})();
		return store ? patiently(store, work, signal) : work();
	}

	/** Reserve paths (a trailing `/` marks a whole directory tree) for this agent. */
	lock(
		paths: string[],
		reason: string,
	): { ok: true; leases: Lease[]; held: number } | { ok: false; conflicts: Array<{ path: string; heldBy: Lease }> } {
		return lockPaths(this.reservationHost(), paths, reason);
	}

	unlock(paths?: string[]): number {
		return unlockPaths(this.reservationHost(), paths);
	}

	/** Whether any agent in the team or agents-communication, this one included, holds a live reservation covering the file (with `tree`, or inside it). */
	reserved(absolute: string, kind?: LeaseKind): boolean {
		return isReserved(this.reservationHost(), absolute, kind);
	}

	/** The line naming another live session that declared the file, if any (`session/editing-notice.ts`). */
	editingNotice(absolute: string, display: string): string | undefined {
		return editingNotice(this.reservationHost(), absolute, display);
	}

	/** Records that this session changed the file, once the change landed. */
	declareEditing(absolute: string): string | undefined {
		return declareEditing(this.reservationHost(), absolute);
	}

	/** Why a formatter run over the whole repository is refused: it rewrites files outside any reservation, so it waits while this agent or another holds one. */
	repoWideFormatRefusal(command: string): string | undefined {
		return repoWideFormat(command) && (this.held.any || this.reservation(undefined, ""))
			? REPO_WIDE_FORMAT_HELD
			: undefined;
	}

	/** Why the file may not be changed (another agent's reservation, in this team or in agents-communication; our lapsed one; or an unreadable team database), or undefined; with no file, any reservation another agent holds. */
	reservation(absolute: string | undefined, display: string, kind?: LeaseKind): string | undefined {
		return reservationText(this.reservationHost(), absolute, display, kind);
	}

	/** Reservations held outside this agent and the subagents it started, with their holders (`outsideReservation`). */
	outsideReservation(): { holders: string[]; text: string } | undefined {
		return outsideReservation(this.reservationHost());
	}

	/** Who changed which file recently, once the database exists; throws when it is unusable. */
	editLog(): EditLog | undefined {
		return this.database.existing()?.edits;
	}

	private inRun = false;

	// Activity the parent and the user see: state, current tool, tokens.
	onAgentStart(): void {
		this.inRun = true;
		this.mail.runStarted();
		this.activity.started();
	}

	/** Delivers held interrupts first; a headless child then leaves, saying how its run ended, because its parent closes its input. */
	async onAgentSettled(status?: string, aborted = false): Promise<void> {
		const wasRunning = this.inRun;
		this.inRun = false;
		if (this.mail.settled()) return; // An interrupt stopped the run: its message starts the next turn.
		if (this.mail.interrupted.aborted) {
			if (!this.headless()) {
				this.activity.idle();
				return;
			}
		} else if (!aborted) {
			await this.mail.awaitWakes?.();
		}
		const me = this.me;
		if (wasRunning && !aborted && status !== "error" && status !== "aborted" && me && this.headless()) {
			let woke = false;
			try {
				woke = this.delivery.deliverBeforeLeave(this.database.current);
			} catch {
				// Busy database: fall through to the pending-wake check.
			}
			if (woke) await this.mail.awaitWakes?.();
			if (woke || wakeGateOf(this.api).hasPendingWake()) return;
		} else if (wakeGateOf(this.api).hasPendingWake()) {
			return; // A waking message is held by the event loop for the next turn.
		}
		if (me && this.headless()) {
			const reason = settleReason(status);
			// Leases the parent reserved stay with the parent until its run ends (`ChildLeases.release`); the row is settled, not retired.
			const parent = namedParent(this.env);
			const db = this.database.current;
			const settled = await this.patiently(() => {
				this.activity.flush(db);
				return this.env[PARENT_HOLDS_LEASES_ENV] === "1" && !!parent && !!db && db.settle(me.id, me, parent, reason);
			});
			await this.leave(reason, settled);
			return;
		}
		// The activity line was cleared by src/ui/activity.ts, which owns it.
		this.activity.idle();
	}

	/** Hands waiting mail to Octocode: every second from the ticker, and at the end of a turn that ran tools (`tools.ts`, `stepEnded`). */
	deliverMail(stepEnded = false): void {
		this.delivery.deliver(this.database.current, stepEnded);
		unlessSessionReplaced(() => this.syncPeerSession(false));
		// The idle-agent rule (`session/idle.ts`) rides this beat and reads its timestamps once a minute.
		this.idle.check();
	}

	/** A team notice this agent reads at its next step; never starts a turn. False when the session cannot take it. */
	notice(text: string, when: NoticeWhen = "next-step"): boolean {
		return this.mail.notice(text, undefined, undefined, when);
	}

	/** This session's model or tool event: the progress the idle-agent rule measures for a main session. */
	readonly onProgress = (): void => this.idle.progressed();

	/** Octocode is about to call the model with `messages`: team mail among them is now delivered. */
	onContext(messages: ReadonlyArray<{ role?: string; customType?: string; details?: unknown }>): void {
		this.delivery.seen(this.database.current, messages);
	}

	readonly onToolStart = (): void => this.activity.toolStarted();
	readonly setActivity = (line: string | undefined): void => this.activity.setLine(line);

	readonly setModel = (route: string | undefined): void => this.activity.setModel(route);

	/** One reply's usage; `model` wrote it (it changes when the user switches models); `unpriced`: that model has no pricing. */
	onUsage(usage: unknown, model: string | undefined, unpriced: boolean): void {
		this.activity.onUsage(usage, model, unpriced);
	}
}
