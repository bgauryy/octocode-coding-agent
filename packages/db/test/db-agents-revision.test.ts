import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, agents, openDatabase, workspaces } from "../src/api.ts";
import * as deliveries from "../src/queries/deliveries.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
beforeEach(() => {
	const root = tmp();
	agent = openDatabase({
		file: path.join(root, "rev.db"),
		mirrorFile: path.join(root, "mirror.db"),
		archiveDir: path.join(root, "archive"),
		privateParent: false,
	});
	workspaces.register(agent.db, { id: "ws", name: "test", root: "/test", binding: "1:1" });
});
afterEach(() => agent.close());

const join = (id: string) =>
	agents.insert(
		agent.db,
		"team",
		{ id: "ws" },
		{
			id,
			role: "main",
			pid: process.pid,
			status: "working",
			joinedAt: 1,
			updatedAt: 1,
			toolCalls: 0,
			input: 0,
			cacheRead: 0,
			output: 0,
			cost: 0,
			unpriced: false,
		},
		{ sessionId: id, activationId: `${id}-1` },
	);

describe("agents.revision", () => {
	it("moves with the team's agent rows, messages and delivery states, and with nothing else", () => {
		const revision = () => agents.revision(agent.db, "team");
		const start = revision();
		expect(revision()).toBe(start);

		join("a");
		const joined = revision();
		expect(joined).not.toBe(start);

		agent.db.exec("CREATE TABLE unrelated(x); INSERT INTO unrelated VALUES (1)");
		expect(revision()).toBe(joined);

		const message = deliveries.insertMessage(agent.db, "team", "ws", "a", "hi", true, undefined, 10);
		const sent = revision();
		expect(sent).not.toBe(joined);

		deliveries.insertDelivery(agent.db, { message, recipient: "a", wake: 0 });
		const queued = revision();
		expect(queued).not.toBe(sent);

		deliveries.markDelivered(agent.db, "a", [message], 20);
		const delivered = revision();
		expect(delivered).not.toBe(queued);
		expect(revision()).toBe(delivered);

		agent.db.prepare("UPDATE agents SET seen_at = seen_at + 5 WHERE id = 'a'").run();
		expect(revision()).not.toBe(delivered);

		expect(agents.revision(agent.db, "other-team")).not.toBe(revision());
	});
});
