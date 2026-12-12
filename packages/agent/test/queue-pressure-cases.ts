import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { PendingMessageQueue } from "../src/agent/state.ts";
import type { AgentMessage } from "../src/types.ts";

const message = (id: number): AgentMessage => ({ role: "user", content: `message ${id}`, timestamp: id });

export function verifyPendingQueue() {
	const queue = new PendingMessageQueue("one-at-a-time");
	const a = message(1),
		b = message(2),
		c = message(3),
		d = message(4);
	queue.enqueue(a, { together: true });
	queue.enqueue(b, { together: true });
	queue.enqueue(c);
	queue.enqueue(d);
	assert.deepEqual(queue.peek(), [a, b]);
	assert.deepEqual(queue.drain(), [a, b]);
	assert(!queue.contains(a));
	assert(!queue.remove(a));
	queue.prepend([a]);
	assert(queue.swap(a, d));
	assert.deepEqual(queue.drain(), [d]);
	queue.insert(b, c);
	assert.deepEqual(queue.drain(), [b]);
	queue.insert(d, b); // A consumed anchor appends, preserving all live messages.
	queue.mode = "all";
	assert.deepEqual(queue.drain(), [c, a, d]);
	assert(!queue.hasItems());
	// Repeated compaction, edits at an advanced head, and clear all preserve exact order.
	for (let round = 0; round < 4; round++) {
		queue.mode = "one-at-a-time";
		const batch = Array.from({ length: 5000 }, (_, n) => message(round * 5000 + n));
		for (const entry of batch) queue.enqueue(entry);
		for (const entry of batch) assert.equal(queue.drain()[0], entry);
		assert(!queue.hasItems());
	}
	// Prepending a large restored backlog must not depend on the JS function argument limit.
	const restored = Array.from({ length: 150000 }, (_, n) => message(n));
	queue.prepend(restored);
	queue.mode = "all";
	assert.deepEqual(queue.drain(), restored);
	queue.enqueue(c);
	queue.clear();
	assert.deepEqual(queue.peek(), []);
	queue.mode = "one-at-a-time";
	queue.enqueue(c);
	queue.enqueue(c);
	assert(queue.contains(c));
	assert.deepEqual(queue.drain(), [c]);
	assert(queue.contains(c), "one duplicate remains queued");
	assert(queue.remove(c));
	assert(!queue.contains(c));
	queue.prepend([c, c]);
	queue.insert(c);
	assert(queue.remove(c));
	assert(queue.contains(c));
	queue.clear();
	assert(!queue.contains(c));
	return { grouped: true, edits: true, consumedBodiesReleased: true, ordered: 20000, restored: restored.length };
}

export function measurePendingQueue(size: number) {
	const queue = new PendingMessageQueue("one-at-a-time");
	for (let n = 0; n < size; n++) queue.enqueue(message(n));
	const start = performance.now();
	let seen = 0;
	while (queue.hasItems()) assert.equal(queue.drain()[0].timestamp, seen++);
	return { size, ms: performance.now() - start, seen };
}
