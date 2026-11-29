import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDb } from "../../db/src/api.ts";
import { agentDbPacingStore, RequestPacer } from "../src/core/model-runtime/request-pacer.ts";
import { openAgentDb } from "../src/storage/database.ts";
import { tmp } from "./octocode/helpers.ts";

const START = 10 * 60_000 + 5;
let file: string;
const opened: AgentDb[] = [];
/** One database connection per stand-in for a process, all on the same file. */
const processPacer = () => {
	const agent = openAgentDb(file);
	opened.push(agent);
	const store = agentDbPacingStore({ ...process.env }, () => agent);
	return new RequestPacer(
		() => store,
		Date.now,
		() => 0,
	);
};
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
	file = path.join(tmp(), "pacing.db");
});
afterEach(() => {
	vi.useRealTimers();
	for (const agent of opened.splice(0)) agent.close();
});

describe("one budget across processes", () => {
	it("splits 20 requests per minute between a parent and its children instead of multiplying it", async () => {
		const processes = [processPacer(), processPacer(), processPacer()];
		const at: number[] = [];
		const sends = Array.from({ length: 8 }, (_, i) =>
			processes[i % 3].take("p/m/k", 20, { provider: "p" }).then(() => at.push(Date.now() - START)),
		);
		await advance(30_000);
		await Promise.all(sends);
		// The burst of 2, then one send per 3 s, whichever process asked.
		expect(at.sort((a, b) => a - b)).toEqual([0, 0, 3_000, 6_000, 9_000, 12_000, 15_000, 18_000]);
	});

	it("shares a block and the adaptive scale", async () => {
		const [one, two] = [processPacer(), processPacer()];
		one.throttle("k", 10_000);
		expect(two.scale("k")).toBe(0.5);
		let sent = false;
		const held = two.take("k", 600, { provider: "p" }).then(() => (sent = true));
		await advance(9_999);
		expect(sent).toBe(false);
		await advance(1);
		await held;
	});

	it("leaves nothing behind when a process crashes: its spacing ends by itself", async () => {
		const crashed = processPacer();
		await crashed.take("k", 20, { provider: "p" });
		await crashed.take("k", 20, { provider: "p" });
		opened.pop()?.close();
		const survivor = processPacer();
		const held = survivor.take("k", 20, { provider: "p" });
		await advance(3_000);
		expect((await held).waitedMs).toBe(3_000);
	});
});
