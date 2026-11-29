import { createHash, randomUUID } from "node:crypto";
import {
	type Api,
	createAssistantMessageEventStream,
	type Model,
	type Provider,
	type SimpleStreamOptions,
} from "@octocodeai/octocode-ai";
import { createPendingAssistantMessage } from "@octocodeai/octocode-ai/utils/assistant-message";
import { getBuiltinModel } from "@octocodeai/octocode-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	configuredRequestsPerMinute,
	configuredTokensPerMinute,
	configuredRateGroup,
	requestRateStep,
	type RequestRateWait,
} from "../src/core/model-runtime/request-rate.ts";
import { memoryPacingStore, RequestPacer } from "../src/core/model-runtime/request-pacer.ts";
import { type ModelRequestHost, streamSimpleChatModel } from "../src/core/model-runtime/requests.ts";
import { ModelCatalog } from "../src/core/model-runtime/catalog.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { ModelsJsonProvider } from "../src/core/model-config.ts";

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
});

afterEach(() => {
	vi.useRealTimers();
});

const model = (provider: string, id = "m") => ({ provider, id }) as unknown as Model<Api>;

/** Settles pending timers and promises up to `ms` of fake time. */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("the limit a model gets", () => {
	const provider: ModelsJsonProvider = {
		requestsPerMinute: 5,
		models: [{ id: "own", requestsPerMinute: 2 }],
		modelOverrides: { builtin: { requestsPerMinute: 3 } },
	};

	it("takes the model's value over the provider's, and the provider's when the model sets none", () => {
		expect(configuredRequestsPerMinute(provider, "own")).toBe(2);
		expect(configuredRequestsPerMinute(provider, "builtin")).toBe(3);
		expect(configuredRequestsPerMinute(provider, "other")).toBe(5);
	});

	it("is read from the setting, then the default of 20, for what models.json leaves unset, and live", () => {
		expect(SETTINGS_DEFAULTS.requestsPerMinute).toBe(20);
		const settings = SettingsManager.inMemory({});
		settings.applyOverrides({ requestsPerMinute: -1 });
		expect(settings.getRequestsPerMinute()).toBe(20);
		expect(settings.hasRequestsPerMinute()).toBe(false);
		settings.applyOverrides({ requestsPerMinute: 7 });
		expect(settings.getRequestsPerMinute()).toBe(7);
		expect(settings.hasRequestsPerMinute()).toBe(true);
		settings.applyOverrides({ requestsPerMinute: 0 });
		expect(settings.getRequestsPerMinute()).toBe(0);
		// The runtime reads the setting for each request: model > modelOverrides > provider > setting.
		let live = 7;
		const catalog = {
			layers: { config: { getProvider: () => provider } },
			defaultRequestsPerMinute: () => live,
		};
		const limitOf = (id: string) =>
			ModelCatalog.prototype.requestsPerMinute.call(catalog, { provider: "p", id } as unknown as Model<Api>);
		expect(limitOf("own")).toBe(2);
		expect(limitOf("builtin")).toBe(3);
		expect(limitOf("other")).toBe(5);
		catalog.layers.config.getProvider = () => ({ models: [] });
		expect(limitOf("other")).toBe(7);
		live = 0;
		expect(limitOf("other")).toBe(0);
	});

	it("gives a token budget the same precedence", () => {
		const budgets: ModelsJsonProvider = {
			tokensPerMinute: 500,
			models: [{ id: "own", tokensPerMinute: 100 }],
			modelOverrides: { builtin: { tokensPerMinute: 300 } },
		};
		expect(configuredTokensPerMinute(budgets, "own")).toBe(100);
		expect(configuredTokensPerMinute(budgets, "builtin")).toBe(300);
		expect(configuredTokensPerMinute(budgets, "other")).toBe(500);
		expect(configuredTokensPerMinute(undefined, "x")).toBeUndefined();
	});

	it("has none when models.json sets none, so the setting decides", () => {
		expect(configuredRequestsPerMinute(undefined, "x")).toBeUndefined();
		expect(configuredRequestsPerMinute({ models: [{ id: "x" }] }, "x")).toBeUndefined();
		// A model's 0 turns the limit off even under a provider limit.
		expect(
			configuredRequestsPerMinute({ requestsPerMinute: 5, models: [{ id: "x", requestsPerMinute: 0 }] }, "x"),
		).toBe(0);
	});

	it("reads a rate group from the model, its override or its provider, in that order", () => {
		const grouped: ModelsJsonProvider = {
			rateGroup: "all",
			models: [{ id: "own", rateGroup: "mine" }],
			modelOverrides: { builtin: { rateGroup: "builtins" } },
		};
		expect(configuredRateGroup(grouped, "own")).toBe("mine");
		expect(configuredRateGroup(grouped, "builtin")).toBe("builtins");
		expect(configuredRateGroup(grouped, "other")).toBe("all");
		expect(configuredRateGroup(undefined, "x")).toBeUndefined();
	});
});

const HASH_K = createHash("sha256").update("k").digest("hex").slice(0, 12);
/** The path tests share the agent database, so each run paces its own providers. */
const RUN = randomUUID();
const OK = { stopReason: "stop" } as const;
const pacerOf = (store = memoryPacingStore()) =>
	new RequestPacer(
		() => store,
		Date.now,
		() => 0,
	);
const send = (step: ReturnType<typeof requestRateStep>, credential?: string, upstream: SimpleStreamOptions = {}) =>
	step.wrap<SimpleStreamOptions>(upstream, credential).onPayload?.({}, model("p"));

describe("the physical request path", () => {
	function setup(
		limitOf: (model: Model<Api>) => number | undefined,
		retriesPerRequest = 0,
		payloadEachAttempt = false,
	) {
		const sent: string[] = [];
		const provider = {
			streamSimple: (requestModel: Model<Api>, _context: unknown, options: SimpleStreamOptions) => {
				const stream = createAssistantMessageEventStream();
				const message = createPendingAssistantMessage(requestModel);
				message.stopReason = "stop";
				queueMicrotask(async () => {
					try {
						await options.onPayload?.({}, requestModel);
						sent.push(requestModel.provider);
						for (let i = 0; i < retriesPerRequest; i++) {
							await options.onTransportRetry?.();
							if (payloadEachAttempt) await options.onPayload?.({}, requestModel);
							sent.push(requestModel.provider);
						}
						stream.push({ type: "done", reason: "stop", message });
						stream.end(message);
					} catch (error) {
						// A real provider turns an aborted hook into an aborted result.
						const aborted = { ...message, stopReason: "aborted" as const, errorMessage: String(error) };
						stream.push({ type: "error", reason: "aborted", error: aborted });
						stream.end(aborted);
					}
				});
				return stream;
			},
		} as unknown as Provider;
		const host: ModelRequestHost = {
			getProvider: () => provider,
			getAuth: async () => ({ auth: { apiKey: "key" } }),
			getCachePolicy: () => ({ options: {} }) as ReturnType<ModelRequestHost["getCachePolicy"]>,
			requestsPerMinute: limitOf,
			resolveModel: async () => {
				throw new Error("not routed");
			},
			streamSimple: () => {
				throw new Error("not used");
			},
		};
		const send = (providerId: string, options?: Parameters<typeof streamSimpleChatModel>[3]) =>
			streamSimpleChatModel(
				host,
				{
					...getBuiltinModel("amazon-bedrock", "global.zai.glm-5.3"),
					provider: providerId,
					id: "m",
					api: "openai-completions",
					baseUrl: "https://example.invalid/v1",
				},
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				options,
			).result();
		return { send, sent };
	}

	it("passes the burst, holds the next send for its pace and adds the wait to the trace", async () => {
		const { send, sent } = setup(() => 20);
		const provider = `rate-path-${RUN}-a`;
		const start = Date.now();
		for (let i = 0; i < 2; i++) await send(provider);
		expect(sent).toHaveLength(2);
		const waits: (RequestRateWait | undefined)[] = [];
		const third = send(provider, { onCooldownWait: (wait) => waits.push(wait) });
		await advance(2_999);
		expect(sent).toHaveLength(2);
		await advance(1);
		const result = await third;
		expect(sent).toHaveLength(3);
		expect(Date.now()).toBe(start + 3_000);
		expect(result.requestTrace?.throughput?.gateWaitMs).toBe(3_000);
		expect(waits).toEqual([{ provider, until: start + 3_000 }, undefined]);
	});

	it("counts transport retries as sends", async () => {
		const { send, sent } = setup(() => 20, 1);
		const provider = `rate-path-${RUN}-b`;
		await send(provider);
		expect(sent).toHaveLength(2);
		const second = send(provider);
		await advance(0);
		expect(sent).toHaveLength(2);
		await advance(6_000);
		await second;
		expect(sent).toHaveLength(4);
	});

	it("counts a retry once when the transport builds the payload again for it", async () => {
		const { send, sent } = setup(() => 20, 1, true);
		const provider = `rate-path-${RUN}-c`;
		await send(provider);
		expect(sent).toHaveLength(2);
		const second = send(provider);
		await advance(6_000);
		await second;
		expect(sent).toHaveLength(4);
	});

	it("does not limit with 0 or with no limit known, and keeps providers apart", async () => {
		const { send, sent } = setup((model) =>
			model.provider.endsWith("-off") ? 0 : model.provider.endsWith("-none") ? undefined : 1,
		);
		for (let i = 0; i < 30; i++) {
			await send(`rate-path-${RUN}-off`);
			await send(`rate-path-${RUN}-none`);
		}
		expect(sent).toHaveLength(60);
		await send(`rate-path-${RUN}-x`);
		expect(sent).toHaveLength(61);
	});

	it("sheds a background request when only the last slot is left, and counts a compaction summary", async () => {
		const { send, sent } = setup(() => 20);
		const provider = `rate-path-${RUN}-i`;
		await send(provider, { requestPriority: "compaction" } as never);
		const shed = await send(provider, { requestPriority: "background" } as never);
		expect(shed.stopReason).not.toBe("stop");
		expect(sent).toHaveLength(1);
		await send(provider);
		expect(sent).toHaveLength(2);
	});

	it("rejects a request aborted while it waits", async () => {
		const { send, sent } = setup(() => 20);
		const provider = `rate-path-${RUN}-g`;
		await send(provider);
		await send(provider);
		const controller = new AbortController();
		const held = send(provider, { signal: controller.signal });
		await advance(1_000);
		controller.abort();
		const result = await held;
		expect(result.stopReason).toBe("aborted");
		expect(sent).toHaveLength(2);
	});
});

describe("the step", () => {
	it("takes a slot for each wrapped send, so a rerun with a renewed key counts", async () => {
		const step = requestRateStep(model("p"), undefined, { rpm: 20 }, pacerOf());
		await send(step);
		await send(step);
		let third = false;
		const rerun = Promise.resolve(send(step)).then(() => (third = true));
		await advance(2_999);
		expect(third).toBe(false);
		await advance(1);
		await rerun;
	});

	it("gives the slot back when a later step of the send throws", async () => {
		const pacer = pacerOf();
		const step = requestRateStep(model("p"), undefined, { rpm: 5 }, pacer);
		const stopped = step.wrap<SimpleStreamOptions>({
			onPayload: async () => {
				throw new Error("aborted in the throughput wait");
			},
		});
		await expect(stopped.onPayload?.({}, model("p"))).rejects.toThrow("aborted");
		const next = requestRateStep(model("p"), undefined, { rpm: 5 }, pacer);
		const start = Date.now();
		await send(next);
		expect(Date.now()).toBe(start);
	});

	it("gives the slot back when a later step of a transport retry throws", async () => {
		const pacer = pacerOf();
		const step = requestRateStep(model("p"), undefined, { rpm: 60 }, pacer);
		const hooks = step.wrap<SimpleStreamOptions>({
			onTransportRetry: async () => {
				throw new Error("aborted");
			},
		});
		await hooks.onPayload?.({}, model("p"));
		await expect(hooks.onTransportRetry?.()).rejects.toThrow("aborted");
		// The burst of 5 holds the first send and four more: the failed retry's slot was given back.
		const start = Date.now();
		for (let i = 0; i < 4; i++) await send(requestRateStep(model("p"), undefined, { rpm: 60 }, pacer));
		expect(Date.now()).toBe(start);
	});

	it("keys by provider, model and a hash of the credential, never the credential", async () => {
		const store = memoryPacingStore();
		const pacer = pacerOf(store);
		const step = (id: string, group?: string) => requestRateStep(model("p", id), undefined, { rpm: 1, group }, pacer);
		const on = (s: ReturnType<typeof step>, credential: string, id = "m") =>
			s.wrap<SimpleStreamOptions>({}, credential).onPayload?.({}, model("p", id));
		await on(step("a"), "sk-secret-1", "a");
		// A different model and a different credential are separate budgets: neither waits.
		const start = Date.now();
		await on(step("b"), "sk-secret-1", "b");
		await on(step("a"), "sk-secret-2", "a");
		expect(Date.now()).toBe(start);
		const same = on(step("a"), "sk-secret-1", "a");
		await advance(0);
		expect(Date.now()).toBe(start);
		await advance(60_000);
		await same;
		expect(JSON.stringify([...store.keys()])).not.toContain("secret");
	});

	it("shares one budget across the models of a rate group", async () => {
		const pacer = pacerOf();
		const grouped = (id: string) => requestRateStep(model("p", id), undefined, { rpm: 1, group: "g" }, pacer);
		await send(grouped("a"), "k");
		let second = false;
		const held = Promise.resolve(send(grouped("b"), "k")).then(() => (second = true));
		await advance(59_999);
		expect(second).toBe(false);
		await advance(1);
		await held;
	});

	it("halves the pace once per attempt on a rate limit, and recovers with successes", async () => {
		const pacer = pacerOf();
		const step = requestRateStep(model("p"), undefined, { rpm: 20 }, pacer);
		const hooks = step.wrap<SimpleStreamOptions>({}, "k");
		await hooks.onPayload?.({}, model("p"));
		await hooks.onRateLimit?.(undefined);
		await hooks.onRateLimit?.(undefined);
		expect(pacer.scale("p/m/" + HASH_K)).toBe(0.5);
		for (let i = 0; i < 5; i++) step.observer.onResult?.({ ...OK } as never);
		expect(pacer.scale("p/m/" + HASH_K)).toBe(0.6);
	});

	it("treats a usage-limit or spend-cap 429 as final: no throttle", async () => {
		const pacer = pacerOf();
		const step = requestRateStep(model("p"), undefined, { rpm: 20 }, pacer);
		step.wrap<SimpleStreamOptions>({}, "k");
		step.observer.onResult?.({
			stopReason: "error",
			errorMessage: "429 You exceeded your current quota, check your plan and billing details",
		} as never);
		expect(pacer.scale("p/m/" + HASH_K)).toBe(1);
		step.observer.onResult?.({
			stopReason: "error",
			errorMessage: "429 Too Many Requests: rate limit exceeded",
		} as never);
		expect(pacer.scale("p/m/" + HASH_K)).toBe(0.5);
	});

	it("blocks on a response with no requests remaining until its reset, and honors Retry-After", async () => {
		const pacer = pacerOf();
		const step = requestRateStep(model("p"), undefined, { rpm: 600 }, pacer);
		const hooks = step.wrap<SimpleStreamOptions>({}, "k");
		await hooks.onResponse?.(
			{
				status: 200,
				headers: { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "20s", "retry-after": "30" },
			},
			model("p"),
		);
		let sent = false;
		const held = Promise.resolve(hooks.onPayload?.({}, model("p"))).then(() => (sent = true));
		await advance(29_999);
		expect(sent).toBe(false);
		await advance(1);
		await held;
	});

	it("ignores the rate-limit headers of a spend-cap 429, and keeps those of a rate-limit 429", async () => {
		const spendCap = {
			status: 429,
			headers: { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "20s", "retry-after": "30" },
		};
		for (const [errorMessage, blocked] of [
			["429 You exceeded your current quota, check your plan and billing details", false],
			["429 Too Many Requests: rate limit exceeded", true],
		] as const) {
			const step = requestRateStep(model("p", errorMessage), undefined, { rpm: 600 }, pacerOf());
			const hooks = step.wrap<SimpleStreamOptions>({}, "k");
			await hooks.onResponse?.(spendCap, model("p"));
			step.observer.onResult?.({ stopReason: "error", errorMessage } as never);
			const start = Date.now();
			let sent = false;
			const held = Promise.resolve(hooks.onPayload?.({}, model("p"))).then(() => (sent = true));
			await advance(0);
			expect(sent).toBe(!blocked);
			expect(Date.now()).toBe(start);
			if (blocked) {
				await advance(30_000);
				await held;
			}
		}
	});

	it("leaves hooks that were not set to the upstream", async () => {
		const step = requestRateStep(model("p"), undefined, { rpm: 0 }, pacerOf());
		const onResponse = vi.fn();
		const hooks = step.wrap({ onResponse } as never);
		await (hooks as { onResponse: (r: unknown, m: unknown) => Promise<void> }).onResponse(
			{ status: 200, headers: {} },
			model("p"),
		);
		expect(onResponse).toHaveBeenCalledOnce();
	});
});
