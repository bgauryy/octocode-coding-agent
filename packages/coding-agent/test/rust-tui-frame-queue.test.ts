import { describe, it, expect } from "vitest";
import { FrameQueue } from "../src/modes/rust-tui/frame-queue.ts";

const frame = { type: "resync", reason: "resume" } as const;
describe("terminal reader ownership", () => {
	it("prevents a released picker from consuming or closing the conversation", async () => {
		const queue = new FrameQueue(() => {});
		const picker = queue[Symbol.asyncIterator]();
		queue.release();
		const live = queue[Symbol.asyncIterator]();
		queue.push(frame, 1);
		expect((await picker.next()).done).toBe(true);
		await picker.return?.();
		expect((await live.next()).value).toBe(frame);
	});
	it("does not orphan an outstanding read on overlapping next calls", async () => {
		const queue = new FrameQueue(() => {});
		const reader = queue[Symbol.asyncIterator]();
		const pending = reader.next();
		const overlap = reader.next();
		queue.push(frame, 1);
		await expect(overlap).rejects.toThrow(/pending/);
		expect((await pending).value).toBe(frame);
	});
	it("delivers a transport failure exactly once", async () => {
		const queue = new FrameQueue(() => {});
		const reader = queue[Symbol.asyncIterator]();
		const pending = reader.next();
		queue.end(new Error("broken pipe"));
		await expect(pending).rejects.toThrow("broken pipe");
		expect((await reader.next()).done).toBe(true);
	});
});

it("registers the outstanding read before a synchronous refill or EOF", async () => {
	let reads = 0;
	const queue = new FrameQueue(() => {
		if (++reads === 1) queue.push(frame, 1);
		else queue.end();
	});
	const reader = queue[Symbol.asyncIterator]();
	expect((await reader.next()).value).toBe(frame);
	expect((await reader.next()).done).toBe(true);
});
