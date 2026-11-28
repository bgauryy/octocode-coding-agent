/**
 * The request-rate step of one chat request (`requests.ts`): a sliding window per session and provider that holds a
 * physical request until fewer than `requestsPerMinute` went out in the last minute. Every send counts: the first
 * attempt, each transport retry, a rerun with a renewed key, compaction summaries and cache-warming refreshes. A
 * background refresh never waits and never takes the last slot: it is shed instead, so it cannot delay the user's next
 * request or land after the entry it refreshes expired. The windows live in memory, so a subagent (its own process)
 * has its own; the shared throughput gate (`throughput-request.ts`) is separate and both apply.
 */

import type { Api, LazyStreamObserver, Model, ProviderRequestOptions, RequestPriority } from "@octocodeai/octocode-ai";
import { createAbortError, sleepUnlessAborted } from "@octocodeai/octocode-ai/utils/abort";
import type { ModelsJsonProvider } from "../model-config.ts";
import { SharedRequestRate } from "./shared-request-rate.ts";
import { ThroughputShedError } from "./throughput-request.ts";

export const REQUEST_RATE_WINDOW_MS = 60_000;

/** A request waiting for a slot in its provider's window: whose, and until when (ms since the epoch). */
export interface RequestRateWait {
	provider: string;
	until: number;
}

export interface RequestRateOptions {
	signal?: AbortSignal;
	/** The session whose window counts the send; without one, the process's window for the provider. */
	sessionId?: string;
	/** `background` (cache warming) is shed rather than delayed. */
	requestPriority?: RequestPriority;
	/** Hears when the request starts waiting for a slot, and `undefined` once that wait is over. */
	onCooldownWait?: (wait: RequestRateWait | undefined) => void;
}

/** A slot taken in a window. `release` gives it back when the send it was taken for never went out. */
export interface RequestSlot {
	waitedMs: number;
	release(): void;
}

/** Windows kept before idle ones are swept: one per session and provider in use. */
const SWEEP_ABOVE = 64;

/** The send times of the last window, per session and provider. Each list holds at most the provider's limit. */
export class RequestRateWindows {
	private readonly sends = new Map<string, number[]>();
	private readonly now: () => number;

	constructor(now: () => number = () => Date.now()) {
		this.now = now;
	}

	/** Takes a slot for `provider`, waiting while the window is full. Returns the ms waited. Rejects with the abort error. */
	async admit(provider: string, limit: number, options: RequestRateOptions = {}): Promise<number> {
		return (await this.take(provider, limit, options)).waitedMs;
	}

	/** Like {@link admit}, but the slot can be given back, so a send stopped after its slot was taken costs none. */
	async take(provider: string, limit: number, options: RequestRateOptions = {}): Promise<RequestSlot> {
		if (limit <= 0) return { waitedMs: 0, release: () => {} };
		const key = options.sessionId === undefined ? provider : `${options.sessionId}\0${provider}`;
		const background = options.requestPriority === "background";
		const started = this.now();
		let waiting = false;
		try {
			for (;;) {
				options.signal?.throwIfAborted();
				const now = this.now();
				if (this.sends.size > SWEEP_ABOVE) this.sweep(now);
				const sends = this.sends.get(key) ?? [];
				while (sends.length > 0 && sends[0] <= now - REQUEST_RATE_WINDOW_MS) sends.shift();
				// A background send never takes the last slot, so with a limit of 1 it is always shed.
				if (sends.length < (background ? limit - 1 : limit)) {
					sends.push(now);
					this.sends.set(key, sends);
					return { waitedMs: Math.max(0, now - started), release: () => this.give(key, sends, now) };
				}
				if (background) {
					throw new ThroughputShedError(
						`background request shed for ${provider}: ${limit} requests per minute leave no slot to spare.`,
					);
				}
				// A lowered limit leaves more sends in the window than it allows: wait until enough of them have left.
				const until = sends[sends.length - limit] + REQUEST_RATE_WINDOW_MS;
				waiting = true;
				options.onCooldownWait?.({ provider, until });
				await sleepUnlessAborted(Math.max(0, until - now), options.signal, createAbortError);
			}
		} finally {
			if (waiting) options.onCooldownWait?.(undefined);
		}
	}

	/** Removes one send made at `at`; a no-op once it left the window or was given back. */
	private give(key: string, sends: number[], at: number): void {
		const index = sends.indexOf(at);
		if (index !== -1) sends.splice(index, 1);
		if (sends.length === 0 && this.sends.get(key) === sends) this.sends.delete(key);
	}

	/** Drops windows whose last send left the window: sessions that ended or went quiet. */
	private sweep(now: number): void {
		for (const [key, sends] of this.sends) {
			if ((sends.at(-1) ?? 0) <= now - REQUEST_RATE_WINDOW_MS) this.sends.delete(key);
		}
	}
}

const requestRateWindows = new RequestRateWindows();
const sharedRequestRate = new SharedRequestRate();

/** The limits of one request: the per-session window and the machine-wide one; 0 or undefined turns a window off. */
export interface RequestLimits {
	session?: number;
	shared?: number;
}

/** What the limits of a model's provider come from. */
export interface RequestRateHost {
	/** Sends per minute one session may make to the model's provider (models.json, else the settings default). */
	requestsPerMinute?(model: Model<Api>): number | undefined;
	/** Sends per minute every session on this machine may make to it together; undefined: no shared limit. */
	sharedRequestsPerMinute?(model: Model<Api>): number | undefined;
}

export function requestLimits(host: RequestRateHost, model: Model<Api>): RequestLimits {
	return { session: host.requestsPerMinute?.(model), shared: host.sharedRequestsPerMinute?.(model) };
}

/** A models.json limit for the model: its own entry or override, else its provider's. Undefined: none configured. */
export function configuredRequestsPerMinute(
	provider: ModelsJsonProvider | undefined,
	modelId: string,
): number | undefined {
	if (!provider) return undefined;
	return (
		provider.models?.find((model) => model.id === modelId)?.requestsPerMinute ??
		provider.modelOverrides?.[modelId]?.requestsPerMinute ??
		provider.requestsPerMinute
	);
}

/** A models.json token budget for the model: its own entry or override, else its provider's. Undefined: none configured. */
export function configuredTokensPerMinute(
	provider: ModelsJsonProvider | undefined,
	modelId: string,
): number | undefined {
	if (!provider) return undefined;
	return (
		provider.models?.find((model) => model.id === modelId)?.tokensPerMinute ??
		provider.modelOverrides?.[modelId]?.tokensPerMinute ??
		provider.tokensPerMinute
	);
}

type Hooks = Pick<ProviderRequestOptions, "onPayload" | "onTransportRetry">;

/**
 * The step for one request to `model`'s provider. `wrap` puts a slot in front of the hooks that start each physical
 * send; `observer` adds the time waited to the request trace's `throughput.gateWaitMs`, once the throughput step has
 * attached it. A limit of 0, or undefined, turns its window off. The session's slot is taken first, so a send waiting on
 * the shared window holds no shared slot while it waits on its own.
 */
export function requestRateStep(
	model: Model<Api>,
	options: RequestRateOptions | undefined,
	limits: RequestLimits,
	windows: RequestRateWindows = requestRateWindows,
	shared: SharedRequestRate = sharedRequestRate,
): { wrap<T extends Hooks>(upstream: T): T; observer: LazyStreamObserver } {
	let waitedMs = 0;
	let reported = false;
	/** Takes a slot, runs `next` (the steps that may still stop the send) and gives the slot back if it throws. */
	const guarded = async <T>(next: () => Promise<T>): Promise<T> => {
		const slot = await windows.take(model.provider, limits.session ?? 0, options);
		waitedMs += slot.waitedMs;
		let sharedSlot: { release(): void } | undefined;
		try {
			const taken = await shared.take(model.provider, limits.shared ?? 0, options);
			sharedSlot = taken;
			waitedMs += taken.waitedMs;
			return await next();
		} catch (error) {
			slot.release();
			sharedSlot?.release();
			throw error;
		}
	};
	const report = (message: { requestTrace?: { throughput?: { gateWaitMs: number } } } | undefined) => {
		if (reported || !message?.requestTrace?.throughput) return;
		reported = true;
		message.requestTrace.throughput.gateWaitMs += waitedMs;
	};
	return {
		// One wrap per send of the request: the first, and a rerun with a renewed key. AI SDK transports call `onPayload`
		// again on each transport retry, after `onTransportRetry` took that attempt's slot.
		wrap: (upstream) => {
			let firstPayload = true;
			return {
				...upstream,
				onPayload: async (payload, payloadModel) => {
					if (!firstPayload) return upstream.onPayload?.(payload, payloadModel);
					firstPayload = false;
					return guarded(async () => upstream.onPayload?.(payload, payloadModel));
				},
				onTransportRetry: () => guarded(async () => upstream.onTransportRetry?.()),
			};
		},
		observer: {
			onEvent: (event) => {
				if (event.type === "done") report(event.message);
				else if (event.type === "error") report(event.error);
			},
			onResult: report,
		},
	};
}
