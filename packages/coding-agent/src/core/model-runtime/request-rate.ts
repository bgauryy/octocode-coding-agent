/**
 * The request-rate step of one chat request (`requests.ts`): it holds a physical request until its key's pace allows it
 * (`request-pacer.ts`). Every send counts: the first attempt, each transport retry, a rerun with a renewed key,
 * compaction summaries and cache-warming refreshes. A background refresh never waits and never takes the last slot: it
 * is shed instead, so it cannot delay the user's next request or land after the entry it refreshes expired. The key is
 * built by `rate-key.ts`: the provider, model and a stable account id (`oauth`, or a short key fingerprint; never a
 * token), or the models.json `rateGroup` in place of the model, and its budget is shared with every process of the machine, so a subagent splits its parent's limit. The
 * response then feeds the pacer: a rate limit halves the pace, rate-limit headers set a block or the limit itself.
 */

import {
	type Api,
	type ErrorKind,
	type LazyStreamObserver,
	type Model,
	parseRateLimitHint,
	type RateLimitHint,
	type ProviderRequestOptions,
	type RequestPriority,
} from "@octocodeai/octocode-ai";
import type { ModelsJsonProvider } from "../model-config.ts";
import { type PaceWait, RequestPacer } from "./request-pacer.ts";
import { coolsDown } from "./provider-cooldown.ts";
import { accountId, rateKey } from "./rate-key.ts";

/** A request waiting for its key's pace: whose provider, and until when (ms since the epoch). */
export type RequestRateWait = PaceWait;

export interface RequestRateOptions {
	signal?: AbortSignal;
	/** `background` (cache warming) is shed rather than delayed. */
	requestPriority?: RequestPriority;
	/** The most a server-imposed block may make the request wait (default 60 s; 0: no limit). */
	maxRetryDelayMs?: number;
	/** Hears when the request starts waiting for its pace, and `undefined` once that wait is over. */
	onCooldownWait?: (wait: RequestRateWait | undefined) => void;
}

const requestPacer = new RequestPacer();

/** The limit of one request: requests per minute (0 or undefined: unpaced) and where it came from. */
export interface RequestLimits {
	rpm?: number;
	/** The user set the limit (models.json or settings), so a response's limit header does not replace it. */
	explicit?: boolean;
	/** The models.json `rateGroup`: models naming it share one budget. */
	group?: string;
}

/** What the limits of a model's provider come from. */
export interface RequestRateHost {
	/** Sends per minute the machine may make to the model's provider (models.json, else the settings default). */
	requestsPerMinute?(model: Model<Api>): number | undefined;
	/** A machine-wide limit that takes the place of `requestsPerMinute`; undefined: none. */
	sharedRequestsPerMinute?(model: Model<Api>): number | undefined;
	/** Whether the user set `requestsPerMinute` (models.json or settings) rather than the product default applying. */
	requestsPerMinuteExplicit?(model: Model<Api>): boolean;
	/** The models.json `rateGroup` of the model. */
	rateGroup?(model: Model<Api>): string | undefined;
}

export function requestLimits(host: RequestRateHost, model: Model<Api>): RequestLimits {
	const shared = host.sharedRequestsPerMinute?.(model);
	return {
		rpm: shared ?? host.requestsPerMinute?.(model),
		explicit: shared !== undefined || (host.requestsPerMinuteExplicit?.(model) ?? false),
		group: host.rateGroup?.(model),
	};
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

/** A models.json `rateGroup` for the model: its own entry or override, else its provider's. Undefined: none. */
export function configuredRateGroup(provider: ModelsJsonProvider | undefined, modelId: string): string | undefined {
	if (!provider) return undefined;
	return (
		provider.models?.find((model) => model.id === modelId)?.rateGroup ??
		provider.modelOverrides?.[modelId]?.rateGroup ??
		provider.rateGroup
	);
}

type Hooks = Pick<ProviderRequestOptions, "onPayload" | "onTransportRetry" | "onResponse" | "onRateLimit">;

/**
 * The step for one request to `model`. `wrap` puts a slot in front of the hooks that start each physical send and
 * reads each response; `credential` (the resolved key) only picks the pacing key, as a hash. `observer` adds the time
 * waited to the request trace's `throughput.gateWaitMs`, once the throughput step has attached it, and settles the
 * request's outcome into the pace. A limit of 0, or undefined, turns pacing off.
 */
export function requestRateStep(
	model: Model<Api>,
	options: RequestRateOptions | undefined,
	limits: RequestLimits,
	pacer: RequestPacer = requestPacer,
): { wrap<T extends Hooks>(upstream: T, credential?: string, source?: string): T; observer: LazyStreamObserver } {
	let waitedMs = 0;
	let reported = false;
	let throttled = false;
	/** The rate-limit headers of a 429, held until the failure says whether it is a rate limit or a spend cap. */
	let pending: RateLimitHint | undefined;
	const scope = limits.group === undefined ? model.id : `group:${limits.group}`;
	let key = rateKey(model.provider, scope, accountId(undefined, undefined));
	const rpm = limits.rpm ?? 0;
	/** Takes a slot, runs `next` (the steps that may still stop the send) and gives the slot back if it throws. */
	const guarded = async <T>(next: () => Promise<T>): Promise<T> => {
		throttled = false;
		const slot = await pacer.take(key, rpm, { ...options, provider: model.provider, explicit: limits.explicit });
		waitedMs += slot.waitedMs;
		try {
			return await next();
		} catch (error) {
			slot.release();
			throw error;
		}
	};
	const applyPending = () => {
		if (pending) pacer.learn(key, pending, limits.explicit ?? false);
		pending = undefined;
	};
	const throttle = () => {
		if (rpm <= 0 || throttled) return;
		throttled = true;
		pacer.throttle(key);
	};
	const settle = (
		message:
			| {
					stopReason?: string;
					errorMessage?: string;
					errorKind?: ErrorKind;
					requestTrace?: { throughput?: { gateWaitMs: number } };
			  }
			| undefined,
	) => {
		if (!message) return;
		if (!reported && message.requestTrace?.throughput) {
			reported = true;
			message.requestTrace.throughput.gateWaitMs += waitedMs;
		}
		if (message.stopReason === "error") {
			// A usage-limit or spend-cap 429 is final: its headers say nothing about the pace. A rate limit teaches the
			// key its Retry-After and reset also with pacing off, for the paced requests that share the key.
			if (coolsDown(message.errorMessage, message.errorKind)) {
				applyPending();
				throttle();
			}
			pending = undefined;
		} else if (message.stopReason !== "aborted" && rpm > 0) pacer.succeed(key);
	};
	return {
		// One wrap per send of the request: the first, and a rerun with a renewed key. AI SDK transports call `onPayload`
		// again on each transport retry, after `onTransportRetry` took that attempt's slot.
		wrap: (upstream, credential, source) => {
			key = rateKey(model.provider, scope, accountId(credential, source));
			let firstPayload = true;
			return {
				...upstream,
				onPayload: async (payload, payloadModel) => {
					if (!firstPayload) return upstream.onPayload?.(payload, payloadModel);
					firstPayload = false;
					return guarded(async () => upstream.onPayload?.(payload, payloadModel));
				},
				onTransportRetry: () => guarded(async () => upstream.onTransportRetry?.()),
				onResponse: async (response, responseModel) => {
					const hint = parseRateLimitHint(response.headers);
					if (response.status === 429) pending = hint;
					else pacer.learn(key, hint, limits.explicit ?? false);
					await upstream.onResponse?.(response, responseModel);
				},
				onRateLimit: async (delay) => {
					applyPending();
					throttle();
					await upstream.onRateLimit?.(delay);
				},
			};
		},
		observer: {
			onEvent: (event) => {
				if (event.type === "done") settle(event.message);
				else if (event.type === "error") settle(event.error);
			},
			onResult: settle,
		},
	};
}
