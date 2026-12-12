import assert from "node:assert/strict";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { resolveTarget, interruptRefusal } from "../../src/octocode/team/routing.ts";

export function verifyTeamRouting() {
	const row = (id: string, parentId?: string, role = id): Member => ({
		id,
		role,
		parentId,
		pid: process.pid,
		status: "idle",
		joinedAt: 0,
		updatedAt: 0,
		toolCalls: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cost: 0,
		unpriced: false,
	});
	const members = [
		row("orchestrator"),
		row("lead-a", "orchestrator"),
		row("lead-b", "orchestrator"),
		row("worker-a", "lead-a", "reviewer"),
		row("worker-b", "lead-b", "reviewer"),
		row("other-root"),
	];
	const ids = (from: string, to: string, parent?: string, answering?: string, stalled: Member[] = []) => {
		const result = resolveTarget(members, from, to, parent, from, stalled, answering);
		return typeof result === "string" ? result : result.map((m) => m.id);
	};
	assert.deepEqual(ids("orchestrator", "all"), ["lead-a", "lead-b"]);
	assert.deepEqual(ids("lead-a", "all", "orchestrator"), ["orchestrator", "lead-b", "worker-a"]);
	assert.deepEqual(ids("worker-a", "all", "lead-a"), ["lead-a"]);
	assert.deepEqual(ids("lead-a", "reviewer", "orchestrator"), ["worker-a"]);
	assert.match(ids("worker-a", "worker-b", "lead-a") as string, /coordinator \(lead-a\)/);
	assert.deepEqual(ids("lead-a", "lead-b", "orchestrator"), ["lead-b"]);
	assert.match(ids("orchestrator", "worker-a") as string, /their coordinator/);
	assert.match(ids("worker-a", "orchestrator") as string, /outside your team/);
	assert.deepEqual(ids("orchestrator", "other-root"), ["other-root"]);
	assert.deepEqual(ids("worker-a", "lead-b", "lead-a", "lead-b"), ["lead-b"]);
	assert.deepEqual(ids("user", "worker-b"), ["worker-b"]);
	const broadcast = resolveTarget(members, "user", "all", undefined, "orchestrator");
	assert.deepEqual(
		(broadcast as Member[]).map((m) => m.id),
		["orchestrator", "lead-a", "lead-b", "worker-a", "worker-b"],
	);
	const stalled = row("late-worker", "lead-a");
	assert.deepEqual(ids("lead-a", "late-worker", "orchestrator", undefined, [stalled]), ["late-worker"]);
	assert.match(ids("lead-b", "late-worker", "orchestrator", undefined, [stalled]) as string, /outside your team/);
	assert.equal(interruptRefusal(members, [members[3]], "lead-a", "worker-a", "lead-a"), undefined);
	assert.match(interruptRefusal(members, [members[3]], "orchestrator", "worker-a", "orchestrator")!, /not one/);
	return { hierarchy: true, roleScope: true, questionReply: true, userControl: true, stalledScope: true };
}

/** Exercise the public send path and persisted reply authorization, beyond the pure routing rule. */
export async function verifyTeamMessaging(dir: string) {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const { Team } = await import("../../src/octocode/team/session.ts");
	const { TeamStore } = await import("../../src/octocode/team/store.ts");
	const { closeSharedAgentDb } = await import("../../../db/src/api.ts");
	const { fakeCtx, fakeHost } = await import("./fake-host.ts");
	fs.mkdirSync(path.join(dir, ".git"));
	const file = path.join(dir, "team.db");
	const started: InstanceType<typeof Team>[] = [];
	const open = (id?: string, parent?: string) => {
		const host = fakeHost();
		const team = new Team(host.api, {
			OCTOCODE_AGENT_DB: file,
			...(id && parent ? { OCTOCODE_AGENT_ID: id, OCTOCODE_PARENT_ID: parent, OCTOCODE_AGENT_ROLE: "general" } : {}),
		});
		team.start(fakeCtx({ cwd: dir, hasUI: false }));
		team.join("Routing regression");
		started.push(team);
		return team;
	};
	let store: ReturnType<typeof TeamStore.open> | undefined;
	try {
		const root = open();
		const other = open();
		const leadA = open("lead-a", root.id);
		const leadB = open("lead-b", root.id);
		const worker = open("worker-a", leadA.id);
		const peer = open("peer-a", leadA.id);
		const foreignWorker = open("worker-b", leadB.id);
		assert.match(JSON.stringify(await root.send(worker.id, "skip the lead")), /outside your team/);
		assert.match(JSON.stringify(await worker.send(foreignWorker.id, "cross branch")), /outside your team/);
		assert.deepEqual(((await worker.send(peer.id, "same team")) as { sent: string[] }).sent, [peer.id]);
		assert.deepEqual(((await leadA.send(leadB.id, "lead exchange")) as { sent: string[] }).sent, [leadB.id]);
		const broadcast = await root.send("all", "Progress?", { replyRequired: true });
		assert("sent" in broadcast && "id" in broadcast);
		assert.deepEqual(
			[...broadcast.sent].sort((a, b) => a.localeCompare(b)),
			[leadA.id!, leadB.id!].sort((a, b) => a.localeCompare(b)),
		);
		assert.match(
			JSON.stringify(await worker.send(undefined, "did not receive", { replyTo: broadcast.id })),
			/outside your team/,
		);
		store = TeamStore.open(dir, file);
		// Mail already received before the hierarchy changed retains its return route.
		const legacy = store.send(other.id!, [worker.id!], "Existing question", { replyRequired: true }).id!;
		assert.deepEqual(((await worker.send(undefined, "Answer", { replyTo: legacy })) as { sent: string[] }).sent, [
			other.id,
		]);
		return {
			publicSend: true,
			leadBroadcast: true,
			sameTeamPeers: true,
			receivedReply: true,
			forgedReplyRefused: true,
		};
	} finally {
		store?.close();
		for (const team of started.reverse()) team.stop();
		closeSharedAgentDb();
	}
}
