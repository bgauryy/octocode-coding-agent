import assert from "node:assert/strict";
import path from "node:path";
import type { Backlog } from "../../src/octocode/backlog/context.ts";

/** Shared deterministic scenarios, usable in the normal suite and an explicitly isolated source replay. */
export async function verifyTaskCallbacks(dir: string) {
	const { openAgentDb } = await import("../../src/storage/database.ts");
	const { fixtureBacklog } = await import("./backlog-fixture.ts");
	const { sessionProgressText, currentStep } = await import("../../src/octocode/backlog/progress.ts");
	const { boardText, openTaskCount, sessionTaskTally } = await import("../../src/octocode/backlog/format.ts");
	const { backlogSnapshot } = await import("../../src/octocode/backlog/snapshot.ts");
	const { completeStep } = await import("../../src/octocode/backlog/tool-step.ts");
	const { getResult } = await import("../../src/octocode/backlog/tool-get.ts");
	const { stepGoals, addSteps } = await import("../../src/octocode/backlog/plan-steps.ts");
	const { applyBacklogCommand } = await import("../../src/octocode/backlog/web-commands.ts");
	const { planParameters } = await import("../../src/octocode/backlog/plan-schema.ts");
	const { childBacklogParameters } = await import("../../src/octocode/backlog/tool-schema.ts");
	const { Value } = await import("typebox/value");
	assert(
		Value.Check(planParameters("plan"), {
			op: "add",
			items: [{ goal: "Work", steps: [{ goal: "Check", callbacks: { before: ["Read"], after: ["Verify"] } }] }],
		}),
	);
	assert(Value.Check(childBacklogParameters("work"), { op: "step", id: "T1", stage: "start" }));
	assert(
		Value.Check(childBacklogParameters("work"), {
			op: "step",
			id: "T1",
			callback: { phase: "after", index: 0 },
			version: 2,
			note: "Verified",
		}),
	);
	const file = path.join(dir, "callbacks.db");
	let db = openAgentDb(file);
	let time = 1000;
	const actor = { id: "lead" };
	let store = fixtureBacklog(
		() => db,
		"repo",
		() => ++time,
	);
	const backlog = () => ({ store, actor }) as Backlog;
	const item = store.add(
		{ title: "Parser", goal: "Accept the format", why: "Requested", createdBy: "user", state: "ongoing" },
		actor,
	);
	const input = stepGoals([
		{
			goal: "Implement",
			callbacks: {
				before: ["Read the specification", "Check current behavior"],
				after: ["Run checks", "Inspect the diff"],
			},
		},
	]);
	try {
		addSteps(backlog(), item.ref, input);
		let task = store.tasks.list({ item: item.ref })[0];
		assert.equal(task.callbacks?.before.length, 2);
		const preview = getResult(backlog(), { id: task.ref }).content[0].text;
		assert.match(preview, /stage: start/);
		assert(!preview.includes("then acknowledge"));
		assert.throws(() => completeStep(backlog(), { id: task.ref, note: "Work done" }), /before callbacks/);
		const started = completeStep(backlog(), { id: task.ref, stage: "start" });
		assert.match(started.content[0].text, /Read the specification/);
		task = store.tasks.get(task.ref)!;
		const v = task.version;
		// A negative index is refused when the call runs (a declared `minimum` is not strict-safe); nothing is acknowledged.
		for (const phase of ["before", "after"] as const)
			assert.throws(
				() => completeStep(backlog(), { id: task.ref, callback: { phase, index: -1 }, note: "Read", version: v }),
				/callback\.index is -1: use 0 or more/,
			);
		assert.equal(store.tasks.get(task.ref)!.version, v);
		assert.match(getResult(backlog(), { id: task.ref }).content[0].text, /Read the specification/);
		assert.throws(
			() =>
				store.tasks.update(task.ref, { callback: { phase: "before", index: 1 }, result: "skip", version: v }, actor),
			/next callback/,
		);
		assert.throws(
			() => completeStep(backlog(), { id: task.ref, callback: { phase: "before", index: 0 }, note: "Read" }),
			/version/,
		);
		assert.equal(store.tasks.get(task.ref)!.version, v);
		completeStep(backlog(), {
			id: task.ref,
			callback: { phase: "before", index: 0 },
			note: "Read and checked",
			version: v,
		});
		assert.throws(
			() =>
				completeStep(backlog(), {
					id: task.ref,
					callback: { phase: "before", index: 0 },
					note: "Read and checked",
					version: v,
				}),
			/changed elsewhere/,
		);
		// Restart: recovery shows the second prompt and preserves the first receipt.
		db.close();
		db = openAgentDb(file);
		store = fixtureBacklog(
			() => db,
			"repo",
			() => ++time,
		);
		task = store.tasks.get(task.ref)!;
		assert.equal(task.callbacks?.before[0].completed?.result, "Read and checked");
		const resumed = getResult(backlog(), { id: task.ref }).content[0].text;
		assert.match(resumed, /Check current behavior/);
		assert.match(resumed, /Last receipt.*before 1.*Read and checked/);
		assert.match(resumed, /verify.*effects/i);
		assert(!resumed.includes("Read the specification"));
		completeStep(backlog(), {
			id: task.ref,
			callback: { phase: "before", index: 1 },
			note: "Baseline checked",
			version: task.version,
		});
		const reported = completeStep(backlog(), { id: task.ref, note: "Implemented and verified" });
		assert.match(reported.content[0].text, /Run checks/);
		task = store.tasks.get(task.ref)!;
		assert.equal(task.state, "done");
		// A retried start after reporting must not suggest reopening, which would erase all receipts.
		assert.throws(() => completeStep(backlog(), { id: task.ref, stage: "start" }), /after callbacks.*backlog get/);
		assert.deepEqual(store.tasks.get(task.ref), task);
		assert.deepEqual((reported.details as { progress: unknown }).progress, { done: 0, open: 1, dropped: 0, total: 1 });
		assert.equal(openTaskCount(store, actor.id), 1);
		assert.deepEqual(sessionTaskTally(store, actor.id), { todo: 0, ongoing: 1, done: 0, dropped: 0 });
		assert.equal(sessionProgressText(store, "elsewhere"), undefined);
		assert.match(sessionProgressText(store, actor.id)!, /0\/1 steps.*after 0\/2/);
		assert.match(currentStep(store, actor.id)!.goal, /Implement/);
		assert.match(boardText(store, actor.id), /T1 .*after 0\/2/);
		assert.deepEqual(backlogSnapshot(store, "repo", time, actor.id).items[0].progress, { done: 0, total: 1 });
		assert.throws(
			() => store.update(item.ref, { close: { kind: "obsolete", text: "No longer needed" } }, actor),
			/open tasks/,
		);
		const finish = () =>
			store.update(
				item.ref,
				{
					state: "done",
					completion: {
						summary: "Ready",
						files: [],
						verification: { status: "passed", summary: "Checks passed" },
						operationKey: "callbacks-done",
					},
				},
				actor,
			);
		assert.throws(finish, /open tasks/);
		for (const index of [0, 1]) {
			task = store.tasks.get(task.ref)!;
			applyBacklogCommand(
				store,
				{
					command: "task.update",
					task: task.ref,
					callback: { phase: "after", index },
					result: `Checked ${index}`,
					version: task.version,
				},
				actor.id,
			);
		}
		task = store.tasks.get(task.ref)!;
		assert.equal(openTaskCount(store, actor.id), 0);
		assert.equal(currentStep(store, actor.id), undefined);
		assert.equal(sessionTaskTally(store, actor.id).done, 1);
		assert.deepEqual(backlogSnapshot(store, "repo", time, actor.id).items[0].progress, { done: 1, total: 1 });
		assert.equal(task.result, "Implemented and verified");
		assert.equal(task.callbacks?.after[1].completed?.result, "Checked 1");
		const closed = getResult(backlog(), { id: task.ref }).content[0].text;
		assert(!closed.includes("Next callback"));
		assert.match(closed, /Last receipt.*after 2.*Checked 1/);
		assert(store.audit(item.ref).some((row) => JSON.stringify(row.after).includes("Checked 1")));
		// Reopening is another attempt; every receipt clears, then drop explicitly stops callbacks.
		task = store.tasks.update(task.ref, { state: "todo", version: task.version }, actor);
		assert(task.callbacks?.before.every((p) => !p.completed));
		assert(task.callbacks?.after.every((p) => !p.completed));
		store.tasks.update(task.ref, { state: "dropped" }, actor);
		assert.equal(finish().state, "done");
		// A completed child task with a pending after prompt still transfers to its parent.
		const child = { id: "worker" };
		let handoff = store.tasks.add(
			{ goal: "Follow up", state: "ongoing", callbacks: { after: ["Review the result"] } },
			child,
		);
		handoff = store.tasks.update(handoff.ref, { state: "done", result: "Reported" }, child);
		const adopted = store.tasks.adopt(child.id, actor.id, actor);
		assert.equal(adopted[0].ref, handoff.ref);
		for (let i = 0; i < 21; i++) {
			const recent = store.tasks.add({ goal: `Later ${i}` }, actor);
			store.tasks.update(recent.ref, { state: "done" }, actor);
		}
		const visible = backlogSnapshot(store, "repo", time, actor.id).sessionTasks!;
		assert.equal(visible.length, 21);
		assert(visible.some((step) => step.ref === handoff.ref));
		assert.equal(openTaskCount(store, actor.id), 1);
		assert.equal(openTaskCount(store, child.id), 0);
		assert.equal(store.tasks.tracked(actor.id)[0].ref, handoff.ref);
		assert.equal(adopted[0].callbacks?.after[0].prompt, "Review the result");
		assert.throws(() => store.tasks.update(handoff.ref, { result: "wrong owner" }, child), /only that session/);
		completeStep(backlog(), {
			id: handoff.ref,
			callback: { phase: "after", index: 0 },
			note: "Reviewed",
			version: adopted[0].version,
		});
		assert.equal(openTaskCount(store, actor.id), 0);
		assert.throws(
			() => store.tasks.add({ goal: "Controls", callbacks: { after: ["\u001b[31m"] } }, actor),
			/visible text/,
		);
		// Configuration is data, not a way to forge receipts or replace a running queue.
		assert.throws(
			() => stepGoals([{ goal: "Bad", callbacks: { before: [{ prompt: "skip", completed: {} }] } }]),
			/arrays|prompts/,
		);
		for (const before of [null, Array(1)]) {
			assert.throws(() => stepGoals([{ goal: "Bad", callbacks: { before } }]), /callbacks\.before/);
		}
		assert.throws(
			() => store.tasks.add({ goal: "Too large", callbacks: { before: Array(5).fill("x".repeat(16384)) } }, actor),
			/65536/,
		);
		assert.throws(() => store.tasks.update(handoff.ref, { callbacks: { before: ["Replace"] } }, actor), /unstarted/);
		// Taking another agent's ongoing step still honors one ongoing step per owner and actor.
		const group = store.add(
			{ title: "Concurrent work", goal: "Coordinate", why: "Requested", createdBy: "user", state: "ongoing" },
			actor,
		);
		store.tasks.add({ goal: "Lead's current step", item: group.ref, state: "ongoing" }, actor);
		const worker = { id: "worker", owners: new Set([actor.id]), item: group.ref };
		const running = store.tasks.add({ goal: "Worker's step", item: group.ref, state: "ongoing" }, worker);
		assert.throws(() => store.tasks.update(running.ref, { state: "ongoing" }, actor), /ongoing/);
		assert.equal(store.tasks.get(running.ref)?.assignee, worker.id);
		return {
			orderedPrompts: 4,
			persistedReceipts: true,
			parentGate: true,
			handoff: true,
			staleAckRefused: true,
			singleOngoing: true,
		};
	} finally {
		db.close();
	}
}
