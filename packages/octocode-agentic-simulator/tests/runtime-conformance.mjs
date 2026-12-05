// Compare the same receipt lifecycle in the real store and offline graph.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replayRuntime } from "../src/runtime-replay.mjs";

await import("../../coding-agent/scripts/source-resolver.ts");
const { TeamStore } = await import("../../coding-agent/src/octocode/team/store.ts");

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "octocode-message-conformance-"));
	const file = join(root, "agent.sqlite");
	const env = { ...process.env, OCTOCODE_HOME: root };
	let store;
	t.after(() => {
		store?.close();
		rmSync(root, { recursive: true, force: true });
	});
	store = TeamStore.open(root, file, env);
	for (const id of ["a", "b"])
		store.save({
			id,
			role: id,
			pid: process.pid,
			status: "idle",
			joinedAt: Date.now(),
			updatedAt: Date.now(),
			toolCalls: 0,
			input: 0,
			cacheRead: 0,
			output: 0,
			cost: 0,
			unpriced: false,
		});
	return {
		get store() {
			return store;
		},
		reopen() {
			store.close();
			store = TeamStore.open(root, file, env);
		},
	};
}

void test("a request remains unanswered after receipt until a correlated reply", (t) => {
	const f = fixture(t);
	const transitions = [];
	const request = f.store.send("a", ["b"], "Review", { replyRequired: true });
	assert.ok(request.id);
	transitions.push({ type: "message-persisted", task: "request", agent: "a" });
	assert.ok(f.store.pending("b").some((item) => item.id === request.id));
	f.store.ack("b", [request.id]);
	assert.ok(f.store.refs.openQuestions().some((item) => item.id === request.id));
	assert.equal(f.store.recent().find((item) => item.id === request.id).state, "awaiting reply");
	transitions.push({ type: "handoff", task: "request", agent: "a" });
	const reply = f.store.send("b", ["a"], "Reviewed", { replyRequired: false, replyTo: request.id });
	assert.ok(f.store.pending("a").some((item) => item.id === reply.id && item.replyTo === request.id));
	assert.equal(f.store.recent().find((item) => item.id === request.id).state, "answered");
	assert.deepEqual(f.store.refs.openQuestions(), []);

	transitions.push({ type: "handoff", task: "reply", agent: "b" });
	const flow = {
		version: 1,
		name: "Reply conformance",
		agents: [{ id: "a" }, { id: "b" }],
		nodes: [
			{
				id: "request",
				type: "message",
				agent: "a",
				to: "b",
				buffered: true,
				replyRequired: true,
			},
			{
				id: "reply",
				type: "message",
				agent: "b",
				to: "a",
				after: ["request"],
				at: 500,
				replyTo: "request",
				replyOutcome: "completed",
			},
		],
	};
	const capture = { types: ["message-persisted", "handoff"], transitions };
	assert.deepEqual(replayRuntime(flow, capture), {
		match: true,
		status: "complete",
		compared: 3,
	});
	const divergent = replayRuntime(flow, {
		...capture,
		transitions: [transitions[0], transitions[2], transitions[1]],
	});
	assert.equal(divergent.match, false);
	assert.equal(divergent.index, 1);
});

void test("replaying a discarded acknowledgement after reopening preserves the durable receipt", (t) => {
	const f = fixture(t);
	const notice = f.store.send("a", ["b"], "Receipt check", { replyRequired: false });
	assert.ok(notice.id);
	assert.ok(f.store.pending("b").some((item) => item.id === notice.id));
	const deliveredAt = Date.now();
	f.store.ack("b", [notice.id], deliveredAt);
	const first = f.store.recent().find((item) => item.id === notice.id);
	assert.equal(first.state, "delivered");
	assert.equal(first.deliveredAt, deliveredAt);
	// The caller lost its acknowledgement; reopen the store and retry the same receipt.
	f.reopen();
	f.store.ack("b", [notice.id], deliveredAt + 100);
	assert.deepEqual(
		f.store.recent().find((item) => item.id === notice.id),
		first,
	);
	assert.deepEqual(f.store.pending("b"), []);

	const flow = {
		version: 1,
		name: "Acknowledgement conformance",
		agents: [{ id: "a" }, { id: "b" }],
		nodes: [
			{
				id: "notice",
				type: "message",
				agent: "a",
				to: "b",
				buffered: true,
				requiresAck: true,
			},
			{
				id: "ack",
				type: "ack",
				agent: "b",
				after: ["notice"],
				acknowledges: ["notice"],
				receiptRecoveryDelay: 20,
			},
		],
	};
	assert.deepEqual(
		replayRuntime(flow, {
			types: ["handoff", "ack-receipt-lost", "ack-reconciled"],
			transitions: [
				{ type: "handoff", task: "notice", agent: "a" },
				{ type: "ack-receipt-lost", task: "ack", agent: "b" },
				{ type: "ack-reconciled", task: "ack", agent: "b" },
			],
		}),
		{ match: true, status: "complete", compared: 3 },
	);
});
