import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, openDatabase, recallVectors, sessions } from "../src/api.ts";
import * as expire from "../src/queries/expire.ts";
import * as purge from "../src/queries/purge.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
beforeEach(() => {
	const dir = tmp("db-vec-erase-");
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
	agent.db.exec(
		"INSERT INTO workspaces (id, name, root, binding) VALUES ('w1', 'one', '/one', '1:1'), ('w2', 'two', '/two', '2:2');",
	);
});
afterEach(() => agent.close());

const unit = Float32Array.from([1, 0]);
const row = (
	workspace: string,
	store: string,
	key: string,
	session?: string,
	scope?: string,
): recallVectors.VectorRow => ({
	workspace,
	store,
	key,
	model: "m",
	hash: key,
	vector: unit,
	payload: "{}",
	...(session ? { session } : {}),
	...(scope ? { scope } : {}),
});
function seed(): void {
	for (const [id, ws] of [
		["s1", "w1"],
		["s2", "w1"],
		["s3", "w2"],
	])
		sessions.bind(agent.db, id, ws);
	agent.mirror.transaction(() =>
		recallVectors.put(agent.mirror.db, [
			row("w1", "transcript", "t1", "s1"),
			row("w1", "archive", "a1", "s1"),
			row("w1", "summary", "c1", "s1"),
			row("w1", "transcript", "t2", "s2"),
			row("w1", "memory", "m1", undefined, "workspace"),
			row("w1", "memory", "mg", undefined, "global"),
			row("w1", "memory", "mp", undefined, "project"),
			row("w1", "backlog", "b1"),
			row("w2", "transcript", "t3", "s3"),
			row("w2", "memory", "m3", undefined, "workspace"),
		]),
	);
}
const keys = (ws: string) =>
	["transcript", "archive", "summary", "memory", "backlog"]
		.flatMap((store) => [...recallVectors.known(agent.mirror.db, ws, store, "m").keys()])
		.sort();
const hits = (ws: string) =>
	recallVectors
		.search(agent.mirror.db, { workspace: ws, model: "m", query: unit, limit: 50 })
		.map((hit) => hit.key)
		.sort();

describe("vectors do not outlive their source", () => {
	it("retains mirrors whose save time is not a decimal nanosecond stamp", () => {
		agent.mirror.db
			.prepare(
				"INSERT INTO session_transcripts(session_id,file,header,byte_size,mtime,file_binding) VALUES ('invalid','/invalid.jsonl','{}',1,'1broken','1:1')",
			)
			.run();
		expect(expire.orphans(agent.db, agent.mirror.db, ["invalid"], Date.now()).transcripts).toBe(0);
		expect(agent.mirror.db.prepare("SELECT 1 FROM session_transcripts WHERE session_id='invalid'").get()).toBeDefined();
	});
	it("sessions.erase deletes the transcript, passage and summary vectors of the erased sessions only", () => {
		seed();
		sessions.erase(agent.db, agent.mirror.db, ["s1"]);
		expect(keys("w1")).toEqual(["b1", "m1", "mg", "mp", "t2"]);
		expect(hits("w1")).toEqual(["b1", "m1", "mg", "mp", "t2"]);
		expect(keys("w2")).toEqual(["m3", "t3"]);
	});

	it("purging a workspace deletes the vectors of what the purge deletes, and no other's", () => {
		seed();
		purge.workspace(agent.db, agent.mirror.db, "w1");
		// Global and project memories survive a workspace purge (`memories WHERE workspace_id`), so their vectors do too.
		expect(keys("w1")).toEqual(["mg", "mp"]);
		expect(hits("w1")).toEqual(["mg", "mp"]);
		expect(keys("w2")).toEqual(["m3", "t3"]);
	});

	it("purging a workspace keeps the vectors of a session it keeps", () => {
		seed();
		purge.workspace(agent.db, agent.mirror.db, "w1", { keepSessions: ["s2"] });
		expect(keys("w1")).toEqual(["mg", "mp", "t2"]);
	});

	it("purging everything deletes every vector but those of kept sessions", () => {
		seed();
		purge.all(agent.db, agent.mirror.db, { keepSessions: ["s3"] });
		expect(keys("w1")).toEqual([]);
		expect(keys("w2")).toEqual(["t3"]);
	});

	it("retention expiry of a transcript deletes its transcript vectors, not the passages or summaries of the session", () => {
		seed();
		const stamp = { size: 1, mtime: "1000000", binding: "1:1" };
		agent.mirror.transaction(() => {
			agent.mirror.db
				.prepare(
					"INSERT INTO session_transcripts(session_id, file, header, byte_size, mtime, file_binding) VALUES (?, ?, '{}', 1, ?, '1:1')",
				)
				.run("s1", "/s1.jsonl", stamp.mtime);
		});
		expire.orphans(agent.db, agent.mirror.db, ["s1"], Date.now());
		expect(keys("w1")).toEqual(["a1", "b1", "c1", "m1", "mg", "mp", "t2"]);
	});
});
