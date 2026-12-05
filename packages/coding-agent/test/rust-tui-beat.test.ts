import { afterEach, describe, expect, it, vi } from "vitest";
import { startHostBeat } from "../src/modes/rust-tui/beat.ts";

afterEach(() => vi.useRealTimers());

describe("the host's liveness beat", () => {
	it("sends a tick every second while a run is active, and none while idle", () => {
		vi.useFakeTimers();
		let active = false;
		const sent: string[] = [];
		const stop = startHostBeat(
			() => active,
			(frame) => sent.push(frame.type),
		);
		vi.advanceTimersByTime(3000);
		expect(sent).toEqual([]);
		active = true;
		vi.advanceTimersByTime(3000);
		expect(sent).toEqual(["host.tick", "host.tick", "host.tick"]);
		stop();
	});

	it("stops for good once stopped", () => {
		vi.useFakeTimers();
		const sent: string[] = [];
		const stop = startHostBeat(
			() => true,
			(frame) => sent.push(frame.type),
		);
		stop();
		vi.advanceTimersByTime(5000);
		expect(sent).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
