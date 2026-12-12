/**
 * Per-provider rate-limit cool-downs. A session, up to six subagent processes, its side calls and peers in other
 * terminals all send with the same key, and each retries on its own; without a shared pause the next request of any of
 * them meets the same throttle. A request that ends in a rate limit records a cool-down for its provider, and every model
 * request start through the runtime waits out what is left of it (`cooldown-request.ts`). This process keeps its own
 * copy, so it sees a record at once and keeps working when the shared store fails; the store (`cooldown-store.ts`, the
 * agent database) shares it with every other process.
 *
 * Keyed by `rateKey(model.provider)` (`rate-key.ts`, the builder pacing uses too), the provider alone. Octocode holds one
 * credential per provider id, so every process on this machine sends a provider's requests with the same account; a
 * custom endpoint is its own provider id in models.json; and providers meter rate limits per account or organization,
 * which several keys can share. Readers that gate work before any request (fallbacks, routing, compaction) know the
 * provider only, and no credential-derived data goes into the shared file.
 */

import { type ErrorKind, isRateLimitedText, isUsageLimitError, planModel } from "@octocodeai/octocode-ai";
import { createAbortError, sleepUnlessAborted } from "@octocodeai/octocode-ai/utils/abort";
import { sharedProviderStore } from "./shared-provider-store.ts";
import { recordProblem } from "../diagnostics-log.ts";
import { agentDbCooldownStore, type Cooldown, type CooldownStore } from "./cooldown-store.ts";

/** One rate-limited request: when it failed, when it went out (undefined when unknown) and the wait the provider asked for. */
interface RateLimitFailure {
	now: number;
	startedAt?: number;
	retryAfterMs?: number;
	/** Upper bound on the computed pause when no retry-after arrived. */
	maxBackoffMs?: number;
}

/**
 * The cool-down after `failure`, given the one last recorded (ended or not): the Rust `cooldown-record` decision
 * (`crates/octocode-core-ai/src/policy/cooldown.rs`, which states how the pause starts, doubles and is capped).
 */
export function nextCooldown(previous: Cooldown | undefined, failure: RateLimitFailure): Cooldown {
	const { now, startedAt, retryAfterMs, maxBackoffMs } = failure;
	return planModel("cooldown-record", {
		previous: previous && { until: previous.until, pauseMs: previous.pauseMs },
		failure: { now, startedAt, retryAfterMs, maxBackoffMs },
	});
}

/**
 * Whether a failed request is a rate limit that clears by waiting; a usage or billing limit is final, not a pause. The
 * adapter's `errorKind` (from the HTTP status and provider code) decides when present; the text only without one.
 */
export function coolsDown(errorMessage: string | undefined, errorKind?: ErrorKind): boolean {
	if (errorKind) return errorKind === "rate_limit";
	return !!errorMessage && isRateLimitedText(errorMessage) && !isUsageLimitError(errorMessage);
}

/** Why a request start does not wait: the cool-down left is longer than the request accepts. */
export interface CooldownRefusal {
	provider: string;
	remainingMs: number;
	maxWaitMs: number;
}

interface CooldownWaitOptions {
	signal?: AbortSignal;
	/** Longest cool-down the caller waits out; a longer one is refused at once. 0 or less: no limit. */
	maxWaitMs?: number;
	/** Hears when the wait starts (its end, ms since the epoch) and once it is over (`undefined`). */
	onWait?: (until: number | undefined) => void;
}

const later = (a: Cooldown | undefined, b: Cooldown | undefined): Cooldown | undefined =>
	!a ? b : !b ? a : b.until > a.until ? b : a;

/** The cool-downs of this process, joined with the shared store's. */
export class ProviderCooldowns {
	private readonly local = new Map<string, Cooldown>();
	private readonly shared: ReturnType<typeof sharedProviderStore<CooldownStore>>;
	private readonly now: () => number;

	constructor(
		openStore: () => CooldownStore,
		now: () => number = () => Date.now(),
		onStoreError: (error: unknown) => void = (error) => recordProblem("provider-cooldowns", error),
	) {
		this.shared = sharedProviderStore(openStore, onStoreError);
		this.now = now;
	}

	/** The cool-down in force for `provider`: the later of this process's and the shared one; undefined when none was. */
	current(provider: string): Cooldown | undefined {
		return later(
			this.local.get(provider),
			this.shared.read((store) => store.read(provider)),
		);
	}

	/** Milliseconds until a request to `provider` may start; 0 when it is not cooling down. */
	remainingMs(provider: string): number {
		const until = this.current(provider)?.until ?? 0;
		return Math.max(0, until - this.now());
	}

	/** Records a rate limit of a request to `provider`, here at once and in the shared store behind it. */
	record(provider: string, failure: Omit<RateLimitFailure, "now">): Cooldown {
		const next = nextCooldown(this.current(provider), { ...failure, now: this.now() });
		this.local.set(provider, later(this.local.get(provider), next) ?? next);
		this.shared.write((store) => store.write(provider, next));
		return next;
	}

	/**
	 * Waits out what is left of `provider`'s cool-down, reading it again after each wait (a peer may have extended it);
	 * returns the refusal instead when what is left exceeds `maxWaitMs`. The signal gives up the wait (an `AbortError`).
	 */
	async wait(provider: string, options: CooldownWaitOptions = {}): Promise<CooldownRefusal | undefined> {
		const { signal, maxWaitMs = 0, onWait } = options;
		let waited = false;
		try {
			for (;;) {
				signal?.throwIfAborted();
				const until = this.current(provider)?.until ?? 0;
				const remainingMs = until - this.now();
				// The Rust `cooldown-wait` decision; each waiting request draws its own spread.
				const plan = planModel("cooldown-wait", { remainingMs, maxWaitMs, random: Math.random() });
				if (plan.action === "go") return undefined;
				if (plan.action === "refuse") return { provider, remainingMs, maxWaitMs };
				onWait?.(until + plan.jitterMs);
				waited = true;
				await sleepUnlessAborted(plan.sleepMs, signal, createAbortError);
			}
		} finally {
			if (waited) onWait?.(undefined);
		}
	}
}

/** The process's cool-downs, shared through the agent database. */
export const providerCooldowns = new ProviderCooldowns(() => agentDbCooldownStore());
