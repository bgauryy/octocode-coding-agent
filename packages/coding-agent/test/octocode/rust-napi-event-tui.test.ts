import { describe, expect, it } from "vitest";
import { loadRustCoreNapi } from "../../src/core/rust-core/napi-bridge.ts";

interface Queued {
	lane: string;
	key?: string | null;
	payloadJson: string;
}
interface Queue {
	enqueue(lane: string, payload: string, key?: string | null): boolean;
	drainLane(lane: string): Queued[];
	drainPriority(): Queued[];
	len(): number;
}
interface EventTuiAddon {
	EventQueueHandle: new (max?: number | null) => Queue;
}

const addon = loadRustCoreNapi() as unknown as Partial<EventTuiAddon> | undefined;
const maybe = addon?.EventQueueHandle ? describe : describe.skip;

maybe("rust napi event/tui", () => {
	const newQueue = (max?: number): Queue => new (addon as EventTuiAddon).EventQueueHandle(max);

	it("drains by priority q1 > q2 > q3", () => {
		const q = newQueue();
		q.enqueue("q3", '"c"');
		q.enqueue("q2", '"b"');
		q.enqueue("q1", '"a"');
		expect(q.len()).toBe(3);
		expect(q.drainPriority().map((e) => [e.lane, e.payloadJson])).toEqual([
			["q1", '"a"'],
			["q2", '"b"'],
			["q3", '"c"'],
		]);
		expect(q.len()).toBe(0);
	});

	it("coalesces by key in place", () => {
		const q = newQueue();
		q.enqueue("q2", "1", "k");
		q.enqueue("q2", "other");
		expect(q.enqueue("q2", "2", "k")).toBe(true);
		expect(q.drainLane("q2").map((e) => e.payloadJson)).toEqual(["2", "other"]);
	});

	it("caps each lane and rejects unknown lanes", () => {
		const q = newQueue(2);
		expect(q.enqueue("q1", "1")).toBe(true);
		expect(q.enqueue("q1", "2")).toBe(true);
		expect(q.enqueue("q1", "3")).toBe(false);
		expect(q.enqueue("q2", "x")).toBe(true);
		expect(() => q.enqueue("q9", "x")).toThrow();
	});
});
