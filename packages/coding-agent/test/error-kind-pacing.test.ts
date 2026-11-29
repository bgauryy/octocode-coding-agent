import type { Api, Model, SimpleStreamOptions } from "@octocodeai/octocode-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountId, rateKey } from "../src/core/model-runtime/rate-key.ts";
import { coolsDown } from "../src/core/model-runtime/provider-cooldown.ts";
import { memoryPacingStore, RequestPacer } from "../src/core/model-runtime/request-pacer.ts";
import { requestRateStep } from "../src/core/model-runtime/request-rate.ts";

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

const model = (provider: string, id = "m") => ({ provider, id }) as unknown as Model<Api>;
const pacerOf = (store = memoryPacingStore()) =>
	new RequestPacer(
		() => store,
		Date.now,
		() => 0,
	);

describe("cool-down and pacing read the error kind before the text", () => {
	it("cools down for a rate_limit kind whatever its wording, and for no other kind", () => {
		expect(coolsDown("Slow down please", "rate_limit")).toBe(true);
		expect(coolsDown("429 Too Many Requests: rate limit exceeded", "quota")).toBe(false);
		expect(coolsDown("429 Too Many Requests: rate limit exceeded", "overloaded")).toBe(false);
	});

	it("keeps reading the text when no kind came", () => {
		expect(coolsDown("429 Too Many Requests: rate limit exceeded")).toBe(true);
		expect(coolsDown("Slow down please")).toBe(false);
	});

	it("throttles the pace on a rate_limit kind with unrecognised text", () => {
		const pacer = pacerOf();
		const step = requestRateStep(model("p"), undefined, { rpm: 20 }, pacer);
		step.wrap<SimpleStreamOptions>({}, "k", "OAuth");
		step.observer.onResult?.({
			stopReason: "error",
			errorMessage: "Slow down please",
			errorKind: "rate_limit",
		} as never);
		expect(pacer.scale(rateKey("p", "m", "oauth"))).toBe(0.5);
	});
});

describe("one key builder for pacing and cool-down", () => {
	it("names an OAuth account the same before and after a token refresh, and never carries a token", () => {
		expect(accountId("access-1", "OAuth")).toBe("oauth");
		expect(accountId("access-2", "OAuth")).toBe("oauth");
		expect(accountId("sk-secret", "ANTHROPIC_API_KEY")).toMatch(/^[0-9a-f]{12}$/);
		expect(accountId(undefined, undefined)).toBe("anon");
		expect(rateKey("p")).toBe("p");
		expect(rateKey("p", "m", "oauth")).toBe("p/m/oauth");
	});

	it("keeps the learned throttle across an OAuth token refresh", async () => {
		const pacer = pacerOf();
		const first = requestRateStep(model("p"), undefined, { rpm: 20 }, pacer);
		first.wrap<SimpleStreamOptions>({}, "access-1", "OAuth");
		first.observer.onResult?.({ stopReason: "error", errorMessage: "429 rate limit exceeded" } as never);
		const refreshed = requestRateStep(model("p"), undefined, { rpm: 20 }, pacer);
		refreshed.wrap<SimpleStreamOptions>({}, "access-2", "OAuth");
		expect(pacer.scale(rateKey("p", "m", "oauth"))).toBe(0.5);
	});
});

describe("a 429 teaches the pace even when the limit is 0", () => {
	it("blocks the key for its Retry-After for a paced request that follows", async () => {
		const pacer = pacerOf();
		const unpaced = requestRateStep(model("p"), undefined, { rpm: 0 }, pacer);
		const hooks = unpaced.wrap<SimpleStreamOptions>({}, "k");
		await hooks.onResponse?.({ status: 429, headers: { "retry-after": "30" } }, model("p"));
		unpaced.observer.onResult?.({ stopReason: "error", errorMessage: "429 rate limit exceeded" } as never);
		const paced = requestRateStep(model("p"), undefined, { rpm: 600 }, pacer);
		let sent = false;
		const held = Promise.resolve(paced.wrap<SimpleStreamOptions>({}, "k").onPayload?.({}, model("p"))).then(
			() => (sent = true),
		);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(sent).toBe(false);
		await vi.advanceTimersByTimeAsync(21_000);
		await held;
		expect(sent).toBe(true);
	});
});
