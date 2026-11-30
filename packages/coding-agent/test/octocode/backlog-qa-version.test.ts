import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateToolArguments } from "@octocodeai/octocode-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import type { QaReview, QaReviewer } from "../../src/octocode/backlog/qa-gate.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

/**
 * A `done` that QA sends back moves the item's version (the review's note): the version read before is then stale, and
 * the retry the refusal advises must be one the model can send with the schema it sees.
 */
let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-qa-version-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

const verdict = (word: "Ready" | "Changes required"): QaReview => ({
	verdict: { verdict: word, summary: word, findings: word === "Ready" ? [] : ["src/a.ts:1 wrong"] },
	model: "m",
	cost: 0,
});
const COMPLETION = { summary: "fixed it", verification: "passed: ran the repro", files: ["src/a.ts"] };

function setup(answers: QaReview[]) {
	const reviewed: string[] = [];
	const reviewer: QaReviewer = async (request) => {
		reviewed.push(request.ref);
		return answers.shift() ?? verdict("Ready");
	};
	const fake = fakeHost();
	registerBacklog(fake.api, { commands: new Subcommands(), isSubagent: false, review: reviewer });
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const ctx = fakeCtx({ cwd, idle: false });
	const tool = (name: string) =>
		fake.tools.get(name) as { parameters: never; execute: (...args: unknown[]) => unknown };
	/** Runs a call and says whether it was accepted. */
	const call = async (name: string, params: Record<string, unknown>) => {
		try {
			await tool(name).execute("id", { reason: "test", ...params }, undefined, undefined, ctx);
			return true;
		} catch {
			return false;
		}
	};
	/** Whether `params` is a call the model can send: valid against the parameters `backlog` declares (the host adds `reason`). */
	const declares = (params: Record<string, unknown>) => {
		try {
			validateToolArguments(
				{ name: "backlog", description: "", parameters: tool("backlog").parameters },
				{ type: "toolCall", id: "c", name: "backlog", arguments: params as never },
			);
			return true;
		} catch {
			return false;
		}
	};
	const store = () => new BacklogStore(() => workspaceDb(cwd).agent, workspaceDb(cwd).workspace.id);
	return { call, declares, store, reviewed };
}

describe("a done that QA sent back", () => {
	it("refuses the stale version and accepts the advised retry, a call the model can send", async () => {
		const t = setup([verdict("Changes required")]);
		const item = { title: "Crash on save", type: "bug", priority: "p1", state: "todo" };
		expect(await t.call("backlogPlan", { op: "add", items: [{ ...item, goal: "No crash", why: "Lost work" }] })).toBe(
			true,
		);
		expect(await t.call("backlog", { op: "claim", id: "B1" })).toBe(true);
		const read = t.store().get("B1")!.version;

		expect(await t.call("backlog", { op: "done", id: "B1", version: read, completion: COMPLETION })).toBe(false);
		const sentBack = t.store().get("B1")!;
		expect(sentBack.state).toBe("ongoing");
		expect(sentBack.version).toBeGreaterThan(read);

		// The version read before the review is stale: refused before any second review runs.
		expect(await t.call("backlog", { op: "done", id: "B1", version: read, completion: COMPLETION })).toBe(false);
		expect(t.reviewed).toEqual(["B1"]);
		expect(t.store().get("B1")?.state).toBe("ongoing");

		// The advised retry, without a version: a call the model's own schema allows, and the store accepts it. One that
		// passes a version is not (`backlog` does not declare it), so the refusal must not ask for one.
		const retry = { op: "done", id: "B1", completion: COMPLETION };
		expect(t.declares(retry)).toBe(true);
		expect(t.declares({ ...retry, version: sentBack.version })).toBe(false);
		expect(await t.call("backlog", retry)).toBe(true);
		expect(t.store().get("B1")?.state).toBe("done");
	});
});
