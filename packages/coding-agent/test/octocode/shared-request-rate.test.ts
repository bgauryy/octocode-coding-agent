import path from "node:path";
import type { Api, Model, SimpleStreamOptions } from "@octocodeai/octocode-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDb } from "../../../db/src/api.ts";
import type { ModelsJsonProvider } from "../../src/core/model-config.ts";
import { ModelCatalog } from "../../src/core/model-runtime/catalog.ts";
import { RequestRateWindows, requestRateStep } from "../../src/core/model-runtime/request-rate.ts";
import {
	configuredSharedRequestsPerMinute,
	SharedRequestRate,
	type SharedRequestStore,
} from "../../src/core/model-runtime/shared-request-rate.ts";
import { agentDbThroughputStore, ThroughputShedError } from "../../src/core/model-runtime/throughput-request.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { tmp } from "./helpers.ts";

const WINDOW = 60_000;
const model = (provider: string) => ({ provider, id: "m" }) as unknown as Model<Api>;
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let file: string;
const opened: AgentDb[] = [];
/** One database connection per stand-in for a process or window, all on the same file. */
const processGate = (): SharedRequestRate => {
	const agent = openAgentDb(file);
	opened.push(agent);
	const store = agentDbThroughputStore({ ...process.env }, () => agent);
	return new SharedRequestRate(() => store);
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(10 * WINDOW + 5);
	file = path.join(tmp(), "shared-rate.db");
});
afterEach(() => {
	vi.useRealTimers();
	for (const agent of opened.splice(0)) agent.close();
});

describe("the shared per-provider request window", () => {
	it("never admits more than the limit across stand-ins for processes, and the rest wait for the oldest to age out", async () => {
		const gates = [processGate(), processGate(), processGate()];
		const start = Date.now();
		const admittedAt: number[] = [];
		const sends = Array.from({ length: 7 }, (_, i) =>
			gates[i % 3].take("p", 3).then(() => admittedAt.push(Date.now() - start)),
		);
		await advance(0);
		expect(admittedAt).toEqual([0, 0, 0]);
		await advance(WINDOW - 1);
		expect(admittedAt).toHaveLength(3);
		await advance(1);
		await advance(0);
		expect(admittedAt).toHaveLength(6);
		await advance(WINDOW);
		await Promise.all(sends);
		expect(admittedAt).toHaveLength(7);
		// Any 60 s span holds at most 3 sends.
		for (const at of admittedAt)
			expect(admittedAt.filter((t) => t >= at && t < at + WINDOW).length).toBeLessThanOrEqual(3);
	});

	it("keeps providers apart and is off at 0", async () => {
		const gate = processGate();
		for (let i = 0; i < 3; i++) await gate.take("a", 3);
		expect((await gate.take("b", 3)).waitedMs).toBe(0);
		for (let i = 0; i < 20; i++) expect((await gate.take("c", 0)).waitedMs).toBe(0);
	});

	it("gives a slot back when the send never went out, for every stand-in", async () => {
		const [one, two] = [processGate(), processGate()];
		const slot = await one.take("p", 1);
		let taken = false;
		const waiting = two.take("p", 1).then(() => (taken = true));
		await advance(1_000);
		expect(taken).toBe(false);
		slot.release();
		slot.release();
		await advance(WINDOW);
		await waiting;
		expect(taken).toBe(true);
	});

	it("frees a crashed process's sends 60 s after they were made, with nothing to clean up", async () => {
		const crashed = processGate();
		await crashed.take("p", 2);
		await crashed.take("p", 2);
		opened.pop()?.close();
		const survivor = processGate();
		let taken = false;
		const waiting = survivor.take("p", 2).then(() => (taken = true));
		await advance(WINDOW - 1);
		expect(taken).toBe(false);
		await advance(1);
		await waiting;
		expect(taken).toBe(true);
	});

	it("sheds a background send that would take the last slot, and a foreground one may take it", async () => {
		const [one, two] = [processGate(), processGate()];
		await one.take("p", 3);
		await two.take("p", 3, { requestPriority: "background" });
		await expect(one.take("p", 3, { requestPriority: "background" })).rejects.toBeInstanceOf(ThroughputShedError);
		expect((await two.take("p", 3)).waitedMs).toBe(0);
		await expect(one.take("p", 1, { requestPriority: "background" })).rejects.toBeInstanceOf(ThroughputShedError);
	});

	it("stops waiting on Esc and leaves no slot held", async () => {
		const gate = processGate();
		await gate.take("p", 1);
		const controller = new AbortController();
		const waits: unknown[] = [];
		const held = gate.take("p", 1, { signal: controller.signal, onCooldownWait: (wait) => waits.push(wait) });
		const outcome = held.catch((error: unknown) => error);
		await advance(10);
		controller.abort();
		expect(((await outcome) as Error).name).toBe("AbortError");
		expect(waits).toHaveLength(2);
		expect(waits[1]).toBeUndefined();
		await advance(WINDOW);
		expect((await gate.take("p", 1)).waitedMs).toBe(0);
	});
});

describe("the step with a shared limit", () => {
	const send = (step: ReturnType<typeof requestRateStep>, extra: Partial<SimpleStreamOptions> = {}) =>
		step.wrap<SimpleStreamOptions>({ ...extra }).onPayload?.({}, model("p"));

	it("applies the per-session window as well: both must admit", async () => {
		const shared = processGate();
		const windows = new RequestRateWindows();
		const step = requestRateStep(model("p"), undefined, { session: 1, shared: 5 }, windows, shared);
		await send(step);
		let second = false;
		const held = Promise.resolve(send(step)).then(() => (second = true));
		await advance(WINDOW - 1);
		expect(second).toBe(false);
		await advance(1);
		await held;
	});

	it("is held by the shared window although the session's own has room", async () => {
		const shared = processGate();
		const other = processGate();
		await other.take("p", 1);
		const step = requestRateStep(model("p"), undefined, { session: 50, shared: 1 }, new RequestRateWindows(), shared);
		let sent = false;
		const held = Promise.resolve(send(step)).then(() => (sent = true));
		await advance(WINDOW - 1);
		expect(sent).toBe(false);
		await advance(1);
		await held;
	});

	it("releases both slots when a later step stops the send", async () => {
		const shared = processGate();
		const windows = new RequestRateWindows();
		const step = requestRateStep(model("p"), undefined, { session: 1, shared: 1 }, windows, shared);
		const refused = step.wrap<SimpleStreamOptions>({
			onPayload: async () => {
				throw new Error("refused");
			},
		});
		await expect(refused.onPayload?.({}, model("p"))).rejects.toThrow("refused");
		expect((await shared.take("p", 1)).waitedMs).toBe(0);
		expect(await windows.admit("p", 1)).toBe(0);
	});

	it("releases the session slot when the shared window sheds a background send", async () => {
		const shared = processGate();
		const windows = new RequestRateWindows();
		const step = requestRateStep(
			model("p"),
			{ requestPriority: "background" },
			{ session: 2, shared: 2 },
			windows,
			shared,
		);
		await shared.take("p", 2);
		await expect(send(step)).rejects.toBeInstanceOf(ThroughputShedError);
		expect(await windows.admit("p", 1)).toBe(0);
	});

	it("does nothing without a shared limit", async () => {
		const failing: SharedRequestStore = {
			reserve: () => {
				throw new Error("store must stay untouched");
			},
			release: () => false,
		};
		const step = requestRateStep(
			model("p"),
			undefined,
			{ session: 0 },
			new RequestRateWindows(),
			new SharedRequestRate(() => failing),
		);
		await send(step);
	});
});

describe("the configured shared limit", () => {
	const provider: ModelsJsonProvider = {
		requestsPerMinuteShared: 5,
		models: [{ id: "own", requestsPerMinuteShared: 2 }],
		modelOverrides: { builtin: { requestsPerMinuteShared: 3 } },
	};

	it("prefers the model, then its override, then the provider", () => {
		expect(configuredSharedRequestsPerMinute(provider, "own")).toBe(2);
		expect(configuredSharedRequestsPerMinute(provider, "builtin")).toBe(3);
		expect(configuredSharedRequestsPerMinute(provider, "other")).toBe(5);
		expect(configuredSharedRequestsPerMinute({ models: [{ id: "x", requestsPerMinuteShared: 0 }] }, "x")).toBe(0);
		expect(configuredSharedRequestsPerMinute(undefined, "x")).toBeUndefined();
	});

	it("falls back to the setting, and is off by default", () => {
		let setting = undefined as number | undefined;
		const configs = new Map<string, ModelsJsonProvider>([["p", provider]]);
		const catalog = {
			layers: { config: { getProvider: (id: string) => configs.get(id) } },
			defaultSharedRequestsPerMinute: () => setting,
		};
		const limit = (providerId: string, id: string) =>
			ModelCatalog.prototype.sharedRequestsPerMinute.call(
				catalog as never,
				{ provider: providerId, id } as unknown as Model<Api>,
			);
		expect(limit("q", "m")).toBeUndefined();
		setting = 7;
		expect(limit("q", "m")).toBe(7);
		expect(limit("p", "other")).toBe(5);
		expect(limit("p", "own")).toBe(2);
	});
});
