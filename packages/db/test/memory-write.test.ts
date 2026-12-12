import path from "node:path";
import { expect, it } from "vitest";
import { memories, openDatabase } from "../src/api.ts";
import { tmp } from "./helpers.ts";

it("updates memory fields while preserving creation time and source session", () => {
	const dir = tmp();
	const agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "mirror.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
	try {
		const fields = {
			scope: "global" as const,
			repoKey: null,
			workspaceId: null,
			kind: "fact",
			title: "initial",
			body: "original",
			keywords: "one",
			pinned: false,
			author: "user",
			now: 11,
		};
		const id = memories.insert(agent.db, { ...fields, sourceSession: "origin" });
		const context = { repoKey: "project-a" };
		expect(memories.visible(agent.db, context, id)).toMatchObject({
			title: "initial",
			body: "original",
			pinned: 0,
			created_at: 11,
			updated_at: 11,
			source_session: "origin",
		});
		memories.update(agent.db, id, {
			...fields,
			scope: "project",
			repoKey: context.repoKey,
			title: "changed",
			body: "revised",
			keywords: "two",
			pinned: true,
			author: "agent",
			now: 22,
		});
		expect(memories.visible(agent.db, context, id)).toMatchObject({
			scope: "project",
			repo_key: "project-a",
			workspace_id: null,
			kind: "fact",
			title: "changed",
			body: "revised",
			keywords: "two",
			pinned: 1,
			author: "agent",
			created_at: 11,
			updated_at: 22,
			source_session: "origin",
		});
	} finally {
		agent.close();
	}
});
