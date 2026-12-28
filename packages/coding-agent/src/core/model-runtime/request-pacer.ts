/**
 * Paces the physical requests of one key (provider, model and credential, or a models.json `rateGroup`) to its
 * requests-per-minute limit. A send is spaced 60000/RPM ms from the last, after a small burst, so the provider never
 * sees the whole minute's budget in one second; under the limit nothing waits. The state lives in a {@link PacingStore}:
 * the agent database's, shared with every process of the machine, so subagents split the budget instead of each having
 * it. A rate limit halves the pace and five successes in a row give a tenth back; `Retry-After` and a spent response
 * budget block the key until the server's time (remaining requests are spread over the time to the reset), and the waiters are released with up to a second of spread.
 */

import { DEFAULT_MAX_RETRY_DELAY_MS, type RateLimitHint, type RequestPriority } from "@octocodeai/octocode-ai";
import { createAbortError, sleepUnlessAborted } from "@octocodeai/octocode-ai/utils/abort";
import { isBusy } from "../../../../db/src/api.ts";
import { recordProblem } from "../diagnostics-log.ts";
import { agentDbPacingStore, memoryPacingStore, type PacingStore } from "./pacing-store.ts";
import { ThroughputShedError } from "./throughput-request.ts";

export { agentDbPacingStore, memoryPacingStore, type PacingStore } from "./pacing-store.ts";

/** The most a released waiter is spread over, so a block's end does not send them all at once. */
const RELEASE_SPREAD_MS = 1_000;
const MIN_SCALE = 0.1;
/** Per-request GCRA smoothing applies only to sub-minute windows; multi-hour/daily resets must not stretch intervals. */
const PACING_WINDOW_MS = 60_000;

/** The spacing and burst of `rpm` requests per minute at `scale` (1 = full pace). */
export function paceOf(rpm: number, scale = 1): { intervalMs: number; burst: number } {
	return {
		intervalMs: Math.max(1, Math.round(60_000 / (rpm * Math.max(MIN_SCALE, scale)))),
		burst: Math.max(1, Math.min(Math.ceil(rpm / 10), 5)),
	};
}

/** A request waiting for its key: whose provider, and until when (ms since the epoch). */
export interface PaceWait {
	provider: string;
	until: number;
}

export interface PaceOptions {
	/** Names the provider in a wait report and a refusal. */
	provider: string;
	signal?: AbortSignal;
	/** Background requests preserve the last slot for interactive work. */
	requestPriority?: RequestPriority;
	/** Allow a background request to wait for spare local capacity. Off by default. */
	backgroundWaitMs?: number;
	/** The user set the limit, so a limit header does not replace it. */
	explicit?: boolean;
	/** The most a server-imposed block may make the request wait (default 60 s; 0: no limit). */
	maxRetryDelayMs?: number;
	/** Hears when the request starts waiting, and `undefined` once that wait is over. */
	onCooldownWait?: (wait: PaceWait | undefined) => void;
}

/** A claimed send. `release` gives it back when the send it was claimed for never went out. */
export interface PaceSlot {
	waitedMs: number;
	release(): void;
}

const NO_SLOT: PaceSlot = { waitedMs: 0, release: () => {} };

/** How long a claim retries against a write lock held by another process before it paces in memory, and the pause between tries. */
const BUSY_CLAIM_MS = 2000;
const BUSY_RETRY_MS = 5;

export class RequestPacer {
	private store: PacingStore | undefined;
	private memory: PacingStore | undefined;
	private degraded = false;
	private warned = false;

	private readonly openStore: () => PacingStore;
	private readonly now: () => number;
	private readonly random: () => number;
	private readonly warn: (error: unknown) => void;

	constructor(
		openStore: () => PacingStore = () => agentDbPacingStore(),
		now: () => number = () => Date.now(),
		random: () => number = Math.random,
		warn: (error: unknown) => void = (error) => void recordProblem("request-pacing", error),
	) {
		this.openStore = openStore;
		this.now = now;
		this.random = random;
		this.warn = warn;
	}

	/** Runs `use` on the shared store; a transient SQLITE_BUSY falls back for that call, a broken store permanently, warning once. */
	private onStore<T>(use: (store: PacingStore) => T, onBusy?: () => T): T {
		if (!this.degraded) {
			try {
				this.store ??= this.openStore();
				return use(this.store);
			} catch (error) {
				if (isBusy(error) && onBusy) return onBusy();
				if (!isBusy(error)) this.degraded = true;
				if (!this.warned) {
					this.warned = true;
					this.warn(error);
				}
			}
		}
		this.memory ??= memoryPacingStore();
		return use(this.memory);
	}

	/** The key's adaptive scale: 1 at full pace, down to 0.1 after rate limits. */
	scale(key: string): number {
		return this.onStore((store) => store.state(key).scale);
	}

	/** The pace of `limit` at the key's scale; while a response's remaining requests are spread to its reset, no faster, one at a time. */
	private paceFor(key: string, limit: number, spreadMs: number): { intervalMs: number; burst: number } {
		const pace = paceOf(limit, this.scale(key));
		return spreadMs > pace.intervalMs ? { intervalMs: spreadMs, burst: 1 } : pace;
	}

	/** Takes one send of `key`'s budget at `rpm` (0 or less: unpaced), waiting while it is spent. Rejects with the abort error. */
	async take(key: string, rpm: number, options: PaceOptions): Promise<PaceSlot> {
		if (rpm <= 0) return NO_SLOT;
		const background = options.requestPriority === "background";
		const maxWaitMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
		const started = this.now();
		let waiting = false;
		let busySince: number | undefined;
		try {
			for (;;) {
				options.signal?.throwIfAborted();
				const now = this.now();
				const hints = this.onStore((store) => store.hints(key, now));
				// A reported limit only slows the pace: the configured or default rate stays the ceiling.
				const learned = !options.explicit ? hints.learnedRpm : undefined;
				const limit = learned === undefined ? rpm : Math.min(learned, rpm);
				const pace = this.paceFor(key, limit, hints.spreadMs);
				// A claim another process's write lock keeps out waits a moment and asks again: the memory fallback would
				// admit it outside the budget the processes share. Only a lock that outlasts BUSY_CLAIM_MS falls back.
				const busyFor = now - (busySince ?? now);
				const claim = this.onStore(
					(store) => store.claim({ key, now, ...pace, background }),
					busyFor < BUSY_CLAIM_MS ? () => undefined : undefined,
				);
				if (claim === undefined) {
					busySince ??= now;
					await sleepUnlessAborted(BUSY_RETRY_MS, options.signal, createAbortError);
					continue;
				}
				busySince = undefined;
				if (claim.admitted) {
					let given = false;
					return {
						waitedMs: Math.max(0, now - started),
						release: () => {
							if (given) return;
							given = true;
							this.onStore((store) => store.release(key, pace.intervalMs, this.now(), claim.tat));
						},
					};
				}
				// Keep claiming at background priority after each wait. A single-slot burst can
				// never spare capacity, and a server block always sheds background work.
				if (
					background &&
					(claim.blocked || pace.burst === 1 || claim.retryAt - started > (options.backgroundWaitMs ?? 0))
				) {
					throw new ThroughputShedError(
						`background request shed for ${options.provider}: ${limit} requests per minute leave no slot to spare.`,
					);
				}
				if (!background && maxWaitMs > 0 && claim.retryAt - started > maxWaitMs) {
					throw new Error(
						`Rate limited: ${options.provider} asks for ${claim.retryAt - started}ms in total, longer than this request waits (${maxWaitMs}ms). The request was not sent.`,
					);
				}
				waiting = true;
				options.onCooldownWait?.({ provider: options.provider, until: claim.retryAt });
				const spread = claim.blocked ? this.random() * RELEASE_SPREAD_MS : 0;
				await sleepUnlessAborted(Math.max(0, claim.retryAt - now) + spread, options.signal, createAbortError);
			}
		} finally {
			if (waiting) options.onCooldownWait?.(undefined);
		}
	}

	/** Holds every send of `key` for `ms` from now (a server's `Retry-After`). */
	block(key: string, ms: number): void {
		const now = this.now();
		this.onStore((store) => store.block(key, now + ms, now));
	}

	/** A rate limit: halves the key's pace, and holds it for the `Retry-After` the server gave. */
	throttle(key: string, retryAfterMs?: number): void {
		this.onStore((store) => store.throttle(key, this.now()));
		if (retryAfterMs !== undefined) this.block(key, retryAfterMs);
	}

	/** A success: five in a row give a tenth of the pace back. */
	succeed(key: string): void {
		this.onStore((store) => store.succeed(key, this.now()));
	}

	/**
	 * What a response said: `Retry-After` is a floor; no requests remaining blocks the key until its reset; a request
	 * limit becomes the pace unless the user set one (`explicit`).
	 */
	learn(key: string, hint: RateLimitHint, explicit: boolean): void {
		if (hint.retryAfterMs !== undefined) this.block(key, hint.retryAfterMs);
		if (hint.requestsRemaining === 0 && hint.resetAt !== undefined) {
			const now = this.now();
			this.onStore((store) => store.block(key, hint.resetAt as number, now));
		}
		const now = this.now();
		const subMinuteWindow = hint.resetAt === undefined || hint.resetAt - now <= PACING_WINDOW_MS;
		const spread =
			subMinuteWindow &&
			hint.requestsRemaining !== undefined &&
			hint.requestsRemaining > 0 &&
			hint.resetAt !== undefined &&
			hint.resetAt > now
				? { spreadMs: Math.ceil((hint.resetAt - now) / hint.requestsRemaining), spreadUntil: hint.resetAt }
				: {};
		const limit = subMinuteWindow && hint.requestsLimit !== undefined && !explicit ? { limit: hint.requestsLimit } : {};
		if (Object.keys(spread).length > 0 || Object.keys(limit).length > 0) {
			this.onStore((store) => store.learn(key, { ...limit, ...spread }, now));
		}
	}
}
