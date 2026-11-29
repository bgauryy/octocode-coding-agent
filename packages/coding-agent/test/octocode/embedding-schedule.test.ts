import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/octocode/history/index/startup.ts", () => ({ embedRecallStores: vi.fn(async () => {}) }));

const { embedRecallStores } = await import("../../src/octocode/history/index/startup.ts");
const { flushEmbedding, noteWorkspace, requestEmbedding, trailingPassPending } =
	await import("../../src/octocode/history/vectors/schedule.ts");

afterEach(() => vi.useRealTimers());

it("a turn ending inside the interval gets one deferred pass instead of being dropped", async () => {
	vi.useFakeTimers();
	noteWorkspace("/ws");
	const now = Date.now();
	requestEmbedding(true, now);
	await flushEmbedding();
	expect(embedRecallStores).toHaveBeenCalledTimes(1);
	requestEmbedding(true, now + 1_000);
	requestEmbedding(true, now + 2_000);
	expect(trailingPassPending()).toBe(true);
	await vi.advanceTimersByTimeAsync(120_000);
	await flushEmbedding();
	expect(trailingPassPending()).toBe(false);
	expect(embedRecallStores).toHaveBeenCalledTimes(2);
});
