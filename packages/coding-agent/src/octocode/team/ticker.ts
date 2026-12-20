import { dbStamp } from "../../../../db/src/api.ts";
import { onSecond } from "../shared/clock.ts";
import { DatabaseBusy, followerFor } from "./database-followers.ts";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";

/** A tick this long after the previous one means the machine slept (or this process stalled): peers could not heartbeat either. */
const SUSPEND_GAP_MS = 15_000;

/** `poll` looks at the database file at most this often. */
const POLL_MS = 250;

/** What watchers (the agents panel) render: live agents, recent traffic, or why the team is off. */
export interface TeamView {
	members: Member[];
	traffic: Traffic[];
	error?: string;
	/** The error is transient (a locked or busy database): the next tick retries. Without it the team is off. */
	retrying?: boolean;
}

interface TickerSource {
	/** Whether the agent is joined: delivery and heartbeats need the ticker even with no watcher. */
	joined(): boolean;
	/** Whether this session has an active turn or active subagents, even before a team DB exists. */
	active?(): boolean;
	/** Delivery and heartbeat work, called on every tick. */
	beat(): void;
	/** The database file, or undefined when nobody created it yet (nothing to read). */
	dbFile(): string | undefined;
	/**
	 * Moves only when the team's own rows (agents, messages, deliveries) change, so another table's write (the backlog, a job,
	 * a sample) does not cost a re-read. Undefined: unavailable now (a locked database), or not provided; the whole-file stamp stands in.
	 */
	revision?(): string | undefined;
	/** One fresh read. */
	read(): TeamView;
	/** How long an unchanged snapshot may be reused; liveness is time-based, so re-read at this interval anyway. */
	maxAgeMs: number;
	/** The machine slept (or this process stalled) from `since` to `now`; called before that tick's beat. */
	resumed(since: number, now: number): void;
	/** Whether something follows the database for changes (the lifecycle bus): the ticker then runs even with no watcher. */
	following?(): boolean;
	/**
	 * Whether the session this ticker serves has ended without telling the team (a session disposed directly, with no
	 * `session_shutdown`). The next tick then calls `abandon` and the ticker stops for good. Absent: the session ends only through
	 * its shutdown event.
	 */
	ended?(): boolean;
	/** The session ended: release what it held. Called once, after the ticker dropped its watchers and subscriptions. */
	abandon?(): void;
	/** The database file changed since the last tick that followed it; called at most once per change. False: the database was busy, so the next tick calls again. */
	changed?(): boolean | void;
}

/**
 * The team's one ticker, on the shared one-second clock: it runs only while the agent is joined or something watches, beats for
 * delivery, and refreshes a cached view for watchers only when the database changed, so watchers never read it.
 */
export class TeamTicker {
	/** Stops the clock subscription; set while the ticker runs. */
	private stopClock: (() => void) | undefined;
	private readonly watchers = new Set<() => void>();
	private cached: TeamView = { members: [], traffic: [] };
	private stamp = "";
	/** The database file this ticker follows for `changed`, and what stops it (the process's follower of that file). */
	private followedFile: string | undefined;
	private stopFollowing: (() => void) | undefined;
	private readAt = 0;
	private polledAt = 0;
	/** Wall time of the previous tick while the timer runs; 0 when it is stopped. */
	private tickedAt = 0;

	private readonly source: TickerSource;
	constructor(source: TickerSource) {
		this.source = source;
	}

	get view(): TeamView {
		return this.cached;
	}

	/** Whether the 1 Hz clock is currently subscribed. */
	get ticking(): boolean {
		return this.stopClock !== undefined;
	}

	/** Call `listener` now and on every tick with a fresh `view`, until the returned function is called. */
	watch(listener: () => void): () => void {
		this.watchers.add(listener);
		const stop = () => {
			this.watchers.delete(listener);
			this.sync();
		};
		try {
			this.refresh(true);
			this.sync();
			listener();
		} catch (error) {
			// The caller never gets the stop function: a watcher it cannot remove would beat after its session ended.
			stop();
			throw error;
		}
		return stop;
	}

	/**
	 * Between ticks: when a write moved the database file, refreshes the view and calls the watchers now, so a panel whose
	 * own clock runs (an agent works) follows a child's row within a fraction of a second. It starts no timer: the caller's
	 * clock drives it, and a stamp check is one stat at most every `POLL_MS`.
	 */
	poll(now: number = Date.now()): void {
		if (this.watchers.size === 0 || now - this.polledAt < POLL_MS) return;
		this.polledAt = now;
		const file = this.source.dbFile();
		if (!file || this.marker(file) === this.stamp) return;
		this.refresh();
		for (const listener of this.watchers) listener();
	}

	/** Start or stop the timer to match whether there is any work. */
	sync(): void {
		const active = this.source.active?.() === true;
		const hasDb = this.source.dbFile() !== undefined;
		const observing = (this.watchers.size > 0 || this.source.following?.() === true) && (hasDb || active);
		const needed = this.source.joined() || observing;
		if (needed && !this.stopClock) {
			this.tickedAt = Date.now();
			this.stopClock = onSecond(() => this.tick());
		} else if (!needed && this.stopClock) {
			this.stopClock();
			this.stopClock = undefined;
			this.tickedAt = 0;
		}
		this.follow();
	}

	reset(): void {
		this.stopFollowing?.();
		this.stopFollowing = undefined;
		this.followedFile = undefined;
		this.cached = { members: [], traffic: [] };
		this.stamp = "";
	}

	/** The session is gone: no watcher, clock or follower outlives it. */
	private end(): void {
		this.watchers.clear();
		this.stopClock?.();
		this.stopClock = undefined;
		this.tickedAt = 0;
		this.reset();
		this.source.abandon?.();
	}

	private tick(): void {
		if (this.source.ended?.()) {
			this.end();
			return;
		}
		// Wall time jumped past the 1-second cadence: a timer cannot fire while the machine sleeps, so neither could any peer's.
		const now = Date.now();
		if (this.tickedAt > 0 && now - this.tickedAt > SUSPEND_GAP_MS) this.source.resumed(this.tickedAt, now);
		this.tickedAt = now;
		this.polledAt = now;
		this.source.beat();
		this.follow();
		if (this.watchers.size === 0) return;
		if (!this.refresh()) return;
		for (const listener of this.watchers) listener();
	}

	/**
	 * Subscribes to the process's follower of the database file while something follows it, and drops it when nothing does
	 * or the file changed. The follower reads the stamp; `changed` runs only when another write moved it, and again at the
	 * next tick when the database was busy. The file may appear later, so each tick looks again.
	 */
	private follow(): void {
		const file = this.source.following?.() === true ? this.source.dbFile() : undefined;
		if (file === this.followedFile) return;
		this.stopFollowing?.();
		this.stopFollowing = undefined;
		this.followedFile = file;
		if (!file) return;
		this.stopFollowing = followerFor(file).subscribe(
			() => {
				if (this.source.changed?.() === false) throw new DatabaseBusy();
			},
			{ initial: true },
		);
	}

	/** What a read would answer to: the team's own revision, else the file's stamp. */
	private marker(file: string): string {
		return this.source.revision?.() ?? dbStamp(file);
	}

	private refresh(force = false): boolean {
		const file = this.source.dbFile();
		if (!file) {
			const next = this.source.read();
			const changed =
				force ||
				next.members.length > 0 ||
				next.traffic.length > 0 ||
				this.cached.members.length > 0 ||
				this.cached.traffic.length > 0 ||
				Boolean(next.retrying) !== Boolean(this.cached.retrying);
			this.cached = next;
			return changed;
		}
		const stamp = this.marker(file);
		const now = Date.now();
		// Retry failed reads; liveness and recent traffic also expire even without a database write.
		if (
			!force &&
			!this.cached.retrying &&
			stamp === this.stamp &&
			(now - this.readAt < this.source.maxAgeMs ||
				(this.cached.members.length === 0 && this.cached.traffic.length === 0))
		)
			return false;
		this.cached = this.source.read();
		this.stamp = stamp;
		this.readAt = now;
		return true;
	}
}
