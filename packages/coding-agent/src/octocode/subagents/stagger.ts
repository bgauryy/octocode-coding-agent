import {
	type Api,
	type Model,
	planModel,
	resolveModelCapabilities,
	type SimpleStreamOptions,
} from "@octocodeai/octocode-ai";
import { resolveCacheRetention } from "@octocodeai/octocode-ai/utils/cache-policy";

/**
 * Spaces out the first model requests of children that share a prompt prefix, where that saves money. A provider's prompt
 * cache entry exists only once the first response to a prefix starts, so siblings that ask together each pay for the
 * whole prefix. Every child starts its process at once, so the siblings boot while the first child's request runs; the
 * first child of a prefix sends its task at once, the others wait (`ready`) until its first reply starts streaming (the
 * cache is then written) and read it instead. No timer bounds the wait: it lasts while the first child is alive and
 * working toward that reply, and ends when its process exits (a crash, a retried start), when its run ends, or on an
 * abort. Once a prefix is warm, later children of it send at once until the cache entry would have lapsed (`warmForMs`).
 * A model where reading the cache costs no less than writing it, or a request that cannot hit a cache, gets no wait at
 * all (`staggerPays`).
 *
 * Only process children await this gate. A pooled child's first request is held by the runtime's own gate (the start
 * request's `prefixStagger`, `crates/octocode-core-ai/src/stagger.rs`), so it never waits twice; this module still
 * tracks its warm and lost signals, so a process sibling of the same prefix waits for it.
 */

/** When a child's own cache lifetime is unknown: shorter than the shortest provider lifetime (5 minutes). */
const WARM_FOR_MS = 240_000;
/** Longest a follower waits for a cold leader's first reply before sending on its own, so a pre-stream leader stall cannot freeze slots. */
export const STAGGER_MAX_WAIT_MS = 20_000;

const cancelled = () => new Error("Subagent cancelled");

interface Leader {
	released: Promise<void>;
	release: () => void;
}

/** What a child of a prefix gets: `warm` when its first reply starts, `ready` to await before its first request. */
export interface StaggerTurn {
	/** This child's first reply started: its siblings may send. A no-op for a child that is not the first. */
	warm: () => void;
	/** Resolves when this child may send its first request; rejects with a cancellation on abort. */
	ready: () => Promise<void>;
	/**
	 * This child's process exited (or failed to start) before its first reply: its siblings stop waiting for it, and the
	 * next one to ask leads. A retried start waits like any sibling. A no-op for a child that is not the first.
	 */
	lost: () => void;
}

/** Resolves with `"released"` when `promise` settles or `"timeout"` after `timeoutMs`; rejects with cancellation on abort. */
function waitFor(
	promise: Promise<void>,
	signal: AbortSignal | undefined,
	ended: AbortSignal,
	timeoutMs?: number,
): Promise<"released" | "timeout"> {
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			ended.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(cancelled());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		ended.addEventListener("abort", onAbort, { once: true });
		if (timeoutMs !== undefined) {
			timer = setTimeout(
				() => {
					cleanup();
					resolve("timeout");
				},
				Math.max(0, timeoutMs),
			);
		}
		void promise.then(() => {
			cleanup();
			resolve("released");
		});
	});
}

/**
 * Whether siblings that wait for the first child's cache entry pay less than siblings that each write it: the Rust
 * `stagger-pays` decision (`crates/octocode-core-ai/src/policy/cooldown.rs`) from the model's prices and whether the
 * request may hit a cache (`cacheRetention` is not `none` and the provider has a cache at all).
 */
export function staggerPays(model: Model<Api>, options: SimpleStreamOptions | undefined): boolean {
	// A model entry without prices (a hand-written one) is unknown: no wait.
	const cost: Partial<Model<Api>["cost"]> | undefined = model.cost;
	const cacheable =
		resolveCacheRetention(options?.cacheRetention, options?.env) !== "none" &&
		resolveModelCapabilities(model, options?.env).cache.mechanism !== "none";
	return planModel("stagger-pays", {
		input: cost?.input ?? 0,
		cacheRead: cost?.cacheRead ?? 0,
		cacheWrite: cost?.cacheWrite ?? 0,
		cacheable,
	}).pays;
}

export class PrefixStagger {
	private readonly leaders = new Map<string, Leader>();
	private readonly warmUntil = new Map<string, number>();

	private readonly warmForMs: number;
	private readonly now: () => number;
	private readonly maxWaitMs: number | undefined;

	constructor(
		warmForMs = WARM_FOR_MS,
		now: () => number = Date.now,
		maxWaitMs: number | undefined = STAGGER_MAX_WAIT_MS,
	) {
		this.warmForMs = warmForMs;
		this.now = now;
		this.maxWaitMs = maxWaitMs;
	}

	/**
	 * Runs `start` for a child of the prefix `key` at once. The child awaits `ready` before its first request: that
	 * resolves at once when it is the first of its prefix or the prefix is warm, otherwise after the first child's first
	 * reply began, or once that child is lost (`lost`) or its run ended: the waiting child that asks next becomes the
	 * first. An abort before the call rejects without starting anything; one during the wait rejects `ready`, and so does
	 * the end of this run: a run that ended never leads. `warmForMs`
	 * is how long the entry this child writes stays warm: its resolved cache lifetime, shortened a little for the clock
	 * skew of a late sibling.
	 */
	async run<T>(
		key: string,
		signal: AbortSignal | undefined,
		start: (turn: StaggerTurn) => Promise<T>,
		warmForMs = this.warmForMs,
	): Promise<T> {
		if (signal?.aborted) throw cancelled();
		let mine: Leader | undefined;
		// Aborted when this run ends: a `ready` still pending then rejects, and no later wake makes this run a leader.
		const ended = new AbortController();
		const isWarm = () => (this.warmUntil.get(key) ?? 0) > this.now();
		// Taken now, not when `ready` is first awaited: siblings started right after this one must find it.
		if (!isWarm() && !this.leaders.has(key)) mine = this.lead(key);
		const warm = () => {
			if (!mine) return;
			this.warmUntil.set(key, this.now() + warmForMs);
			this.end(key, mine);
		};
		const lost = () => {
			if (!mine) return;
			this.end(key, mine);
			mine = undefined;
		};
		const ready = async () => {
			const deadline = this.maxWaitMs !== undefined ? this.now() + this.maxWaitMs : undefined;
			for (;;) {
				if (signal?.aborted || ended.signal.aborted) throw cancelled();
				if (mine || isWarm()) return;
				const remaining = deadline !== undefined ? deadline - this.now() : undefined;
				if (remaining !== undefined && remaining <= 0) return;
				const leader = this.leaders.get(key);
				if (!leader) {
					mine = this.lead(key);
					return;
				}
				if ((await waitFor(leader.released, signal, ended.signal, remaining)) === "timeout") return;
			}
		};
		try {
			return await start({ warm, ready, lost });
		} finally {
			// Every end (a result, a failure, an abort): siblings stop waiting for this run, and its own wait ends.
			ended.abort();
			if (mine) this.end(key, mine);
			mine = undefined;
		}
	}

	private lead(key: string): Leader {
		let release = () => {};
		const released = new Promise<void>((resolve) => (release = resolve));
		const leader: Leader = { released, release };
		this.leaders.set(key, leader);
		return leader;
	}

	private end(key: string, leader: Leader): void {
		if (this.leaders.get(key) === leader) this.leaders.delete(key);
		leader.release();
	}
}

/** One per parent process: its children share the provider's cache. */
export const childStagger = new PrefixStagger();

const unstaggered = (signal: AbortSignal | undefined): StaggerTurn => ({
	warm: () => undefined,
	lost: () => undefined,
	ready: async () => {
		if (signal?.aborted) throw cancelled();
	},
});

/**
 * Launches of one child of `prefix` through the stagger: `staggeredLaunch(prefix, ttl, launch, pays)(update)` is the
 * launch function for one run, which runs `launch` at once with its turn (the warm signal, and the gate its first request
 * awaits). Foreground and background launches both go through it, so parallel siblings of either kind write their
 * prefix once. Without `pays` (`staggerPays`) the turn never waits.
 */
export function staggeredLaunch<T, U>(
	prefix: string,
	ttlMs: number | undefined,
	launch: (signal: AbortSignal | undefined, update: U | undefined, turn: StaggerTurn) => Promise<T>,
	pays: boolean,
): (update?: U) => (signal: AbortSignal | undefined) => Promise<T> {
	// A sibling that starts right before the entry lapses would still miss: keep a tenth as margin.
	const warmForMs = ttlMs === undefined ? undefined : Math.floor(ttlMs * 0.9);
	return (update) => async (signal) => {
		if (pays) return childStagger.run(prefix, signal, (turn) => launch(signal, update, turn), warmForMs);
		if (signal?.aborted) throw cancelled();
		return launch(signal, update, unstaggered(signal));
	};
}
