import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentEvents, openDatabase } from "../../../db/src/api.ts";
import { peerEnd } from "../../src/octocode/timer/peer-end.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";
import { tmp } from "./helpers.ts";

describe("peerEnd judges the latest run of an agent", () => {
	let n = 0;
	const record = (db: ReturnType<typeof openDatabase>, workspace: string, name: string, type: "create" | "delete") =>
		agentEvents.append(db.db, workspace, {
			id: `ev-${n++}`,
			time: new Date(Date.UTC(2026, 11, 5, 12, 0, n)).toISOString(),
			name,
			parentId: null,
			sessionId: null,
			type,
			version: 1,
			data: { agentId: name, reason: type === "delete" ? "completed" : undefined },
		});

	const setup = () => {
		const root = tmp();
		const agent = openDatabase({
			file: path.join(root, "workspaces.db"),
			mirrorFile: path.join(root, "transcripts.db"),
			archiveDir: path.join(root, "archive"),
			privateParent: false,
		});
		return { agent, workspace: registeredWorkspace(root, agent).id };
	};

	it("has ended an agent whose last event is its delete", () => {
		const { agent, workspace } = setup();
		record(agent, workspace, "child-1", "create");
		record(agent, workspace, "child-1", "delete");
		expect(peerEnd(agent.db, agent.db, workspace, "child-1")).toMatchObject({ reason: "completed" });
	});

	it("has not ended an agent that was resumed after its delete", () => {
		const { agent, workspace } = setup();
		record(agent, workspace, "child-1", "create");
		record(agent, workspace, "child-1", "delete");
		record(agent, workspace, "child-1", "create");
		expect(peerEnd(agent.db, agent.db, workspace, "child-1")).toBeUndefined();
	});

	it("ends it again when the resumed run ends", () => {
		const { agent, workspace } = setup();
		for (const type of ["create", "delete", "create", "delete"] as const) record(agent, workspace, "child-1", type);
		expect(peerEnd(agent.db, agent.db, workspace, "child-1")).toMatchObject({ reason: "completed" });
	});

	it("does not end an unknown name", () => {
		const { agent, workspace } = setup();
		expect(peerEnd(agent.db, agent.db, workspace, "nobody")).toBeUndefined();
	});
});
