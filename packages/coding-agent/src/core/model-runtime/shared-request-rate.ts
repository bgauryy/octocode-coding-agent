/**
 * The machine-wide request window of one provider (`requestsPerMinuteShared`): every session and process on this machine
 * counts its sends in the throughput store's reservations (`throughput-request.ts`), under a key of its own, in one
 * sliding 60 s window. A reservation is a timestamp, never a lease: a crashed process leaves nothing to clean up and its
 * sends stop counting 60 s after they were made. The per-session window (`request-rate.ts`) is separate and both apply.
 */

import { randomUUID } from "node:crypto";
import { createAbortError, sleepUnlessAborted } from "@octocodeai/octocode-ai/utils/abort";
import type { RequestPriority } from "@octocodeai/octocode-ai";
import type { ModelsJsonProvider } from "../model-config.ts";
import { THROUGHPUT_WINDOW_MS } from "./throughput-policy.ts";
import { agentDbThroughputStore, ThroughputShedError, type ThroughputStore } from "./throughput-request.ts";

/** What the window needs of the shared store: its reservations. */
export type SharedRequestStore = Pick<ThroughputStore, "reserve" | "release">;

export interface SharedRequestOptions {
	signal?: AbortSignal;
	/** `background` never takes the last slot: it is shed instead of delayed. */
	requestPriority?: RequestPriority;
	/** Hears when the send starts waiting for a slot, and `undefined` once that wait is over. */
	onCooldownWait?: (wait: { provider: string; until: number } | undefined) => void;
}

/** A shared slot. `release` gives it back when the send it was taken for never went out; a second call does nothing. */
export interface SharedRequestSlot {
	waitedMs: number;
	release(): void;
}

const NO_TOKEN_CAP = Number.MAX_SAFE_INTEGER;

export class SharedRequestRate {
	private store: SharedRequestStore | undefined;
	private readonly openStore: () => SharedRequestStore;
	private readonly now: () => number;

	constructor(openStore: () => SharedRequestStore = () => agentDbThroughputStore(), now: () => number = Date.now) {
		this.openStore = openStore;
		this.now = now;
	}

	/** Takes a slot of `provider`'s window, waiting while it is full; `limit` 0 takes none. Rejects with the abort error. */
	async take(provider: string, limit: number, options: SharedRequestOptions = {}): Promise<SharedRequestSlot> {
		if (limit <= 0) return { waitedMs: 0, release: () => {} };
		const background = options.requestPriority === "background";
		// Leaves the last slot to the user: a limit of 1 leaves no slot to spare.
		if (background && limit === 1) throw shed(provider, limit);
		const key = `requests-per-minute-shared:${provider}`;
		const started = this.now();
		let waiting = false;
		try {
			for (;;) {
				options.signal?.throwIfAborted();
				const now = this.now();
				const candidate = {
					key,
					windowStart: Math.floor(now / THROUGHPUT_WINDOW_MS) * THROUGHPUT_WINDOW_MS,
					reservationId: randomUUID(),
				};
				this.store ??= this.openStore();
				const store = this.store;
				const admitted = store.reserve({
					...candidate,
					now,
					estimatedTokens: 0,
					tokenLimit: NO_TOKEN_CAP,
					requestLimit: limit,
					utilization: background ? (limit - 0.5) / limit : 1,
				});
				if (admitted.admitted) {
					return { waitedMs: Math.max(0, now - started), release: () => void store.release(candidate) };
				}
				if (background) throw shed(provider, limit);
				waiting = true;
				options.onCooldownWait?.({ provider, until: admitted.retryAt });
				await sleepUnlessAborted(Math.max(0, admitted.retryAt - now), options.signal, createAbortError);
			}
		} finally {
			if (waiting) options.onCooldownWait?.(undefined);
		}
	}
}

function shed(provider: string, limit: number): ThroughputShedError {
	return new ThroughputShedError(
		`background request shed for ${provider}: ${limit} shared requests per minute leave no slot to spare.`,
	);
}

/** A models.json shared limit for the model: its own entry or override, else its provider's. Undefined: none configured. */
export function configuredSharedRequestsPerMinute(
	provider: ModelsJsonProvider | undefined,
	modelId: string,
): number | undefined {
	if (!provider) return undefined;
	return (
		provider.models?.find((model) => model.id === modelId)?.requestsPerMinuteShared ??
		provider.modelOverrides?.[modelId]?.requestsPerMinuteShared ??
		provider.requestsPerMinuteShared
	);
}
