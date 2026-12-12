import { sleepUnlessAborted } from "@octocodeai/octocode-ai/utils/abort";
import { referenceProvider } from "../../core/model-reference.ts";
import { type ProviderCooldowns, providerCooldowns } from "../../core/model-runtime/provider-cooldown.ts";

/** The provider a run's requests go to: its routed model's (`provider/id[:thinking]`), else the parent session's. */
export function routeProvider(route: { model?: string; parent?: string }): string | undefined {
	return referenceProvider(route.model ?? route.parent);
}

/** Maximum wakeup spread added after a provider 429 cool-down so 64–100 queued siblings do not stampede at once. */
export const RATE_GATE_MAX_JITTER_MS = 1_500;

/** Default full-jitter wakeup spread (`0..1500 ms`). */
export const defaultRateGateJitter = (): number => Math.floor(Math.random() * (RATE_GATE_MAX_JITTER_MS + 1));

/**
 * Holds subagent starts on a provider while it cools down from a rate limit. The cool-down is the one every model
 * request start waits on (`provider-cooldown.ts`): recorded by whichever request met the limit (this session's, a child's
 * or a peer's in another terminal) and shared through the agent database, so several siblings failing on one throttle
 * pause it once. When `jitterMs` is configured, each start held by a cool-down draws its own post-cooldown spread so a
 * large pooled wave wakes smoothly instead of thundering back in the same millisecond; an idle provider adds 0 ms.
 */
export class StartGate {
	private readonly cooldowns: Pick<ProviderCooldowns, "remainingMs">;
	private readonly jitterMs: () => number;

	constructor(cooldowns: Pick<ProviderCooldowns, "remainingMs"> = providerCooldowns, jitterMs: () => number = () => 0) {
		this.cooldowns = cooldowns;
		this.jitterMs = jitterMs;
	}

	/** Milliseconds a run on `route` must still wait before it starts: what is left of its provider's cool-down plus any wakeup jitter. */
	holds(route: { model?: string; parent?: string }): () => number {
		const provider = routeProvider(route);
		if (!provider) return () => 0;
		let releaseAt: number | undefined;
		let spread: number | undefined;
		return () => {
			// A known deadline only moves later. Queue scans need no shared database read
			// until that deadline, when we must check for extensions before admission.
			if (releaseAt !== undefined) {
				const remaining = releaseAt - Date.now();
				if (remaining > 0) return remaining;
			}
			const raw = this.cooldowns.remainingMs(provider);
			if (raw > 0) {
				spread ??= Math.max(0, this.jitterMs());
				const now = Date.now();
				releaseAt = Math.max(releaseAt ?? 0, now + raw + spread);
				return Math.max(raw, releaseAt - now);
			}
			if (releaseAt !== undefined) {
				releaseAt = undefined;
				spread = undefined;
			}
			return 0;
		};
	}

	/** Waits until `route`'s provider is not cooling down, looking again after each wait; the signal gives up the wait. */
	async wait(route: { model?: string; parent?: string }, signal?: AbortSignal): Promise<void> {
		const held = this.holds(route);
		for (;;) {
			signal?.throwIfAborted();
			const remaining = held();
			if (remaining <= 0) return;
			await sleepUnlessAborted(remaining, signal, () => new Error("Cancelled while waiting out a rate limit."));
		}
	}
}

/** The gate of this process's subagent starts, with anti-thundering-herd wakeup jitter enabled. */
export const startGate = new StartGate(providerCooldowns, defaultRateGateJitter);
