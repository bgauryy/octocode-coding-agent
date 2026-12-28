import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateToolArguments } from "@octocodeai/octocode-ai";
import { PARENT_SESSION_ENV } from "@octocodeai/octocode-common/env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import type { QaReview } from "../../src/octocode/backlog/qa-gate.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

/** `backlogPlan add` with a completion: finished small work recorded in one call. */
let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-quick-record-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	vi.unstubAllEnvs();
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

const WORK = { title: "Fix typo", goal: "The typo is gone", why: "Users saw it" };
const DONE = { summary: "fixed it", verification: "passed: read the page", files: ["src/a.ts"] };

function setup(options: { hook?: string; isSubagent?: boolean } = {}) {
	const reviewed: string[] = [];
	let hooks = 0;
	const fake = fakeHost();
	registerBacklog(fake.api, {
		commands: new Subcommands(),
		isSubagent: options.isSubagent ?? false,
		completing: async () => {
			hooks++;
			return options.hook;
		},
		review: async (request): Promise<QaReview> => {
			reviewed.push(request.ref);
			return { verdict: { verdict: "Ready", summary: "fine", findings: [] }, model: "m", cost: 0 };
		},
	});
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const ctx = fakeCtx({ cwd, idle: false });
	const add = async (...items: Record<string, unknown>[]) => {
		const tool = fake.tools.get("backlogPlan");
		// As the agent loop: the arguments pass the declared schema before the tool runs.
		const args = validateToolArguments(tool, {
			type: "toolCall",
			id: "id",
			name: "backlogPlan",
			arguments: { op: "add", items: items as never, reason: "test" },
		});
		const result = await tool.execute("id", args, undefined, undefined, ctx);
		return (result as { content: Array<{ text: string }> }).content[0].text;
	};
	const store = () => new BacklogStore(() => workspaceDb(cwd).agent, workspaceDb(cwd).workspace.id);
	return { add, store, reviewed, hooks: () => hooks };
}

describe("backlogPlan add with a completion", () => {
	it("leaves a done quick item after one call, through the hooks of done", async () => {
		const t = setup();
		const text = await t.add({ ...WORK, completion: DONE });
		expect(text).toMatch(/^Added B1[^]*Updated B1 \[done/);
		expect(t.store().get("B1")).toMatchObject({
			state: "done",
			size: "quick",
			completions: [{ summary: "fixed it", files: [{ path: "src/a.ts" }] }],
		});
		expect(t.hooks()).toBe(1);
	});

	it("takes state done, which says the same", async () => {
		const t = setup();
		await t.add({ ...WORK, state: "done", completion: DONE });
		expect(t.store().get("B1")!.state).toBe("done");
	});

	it("reviews code by the priority rule of any item", async () => {
		const t = setup();
		await t.add({ ...WORK, completion: DONE }, { ...WORK, title: "Blocker", priority: "p1", completion: DONE });
		expect(t.reviewed).toEqual(["B2"]);
	});

	it("records finished work beside planned work in one batch", async () => {
		const t = setup();
		await t.add({ ...WORK, completion: DONE }, { ...WORK, title: "Later", state: "todo" });
		expect(t.store().get("B1")!.state).toBe("done");
		expect(t.store().get("B2")!.state).toBe("todo");
	});

	it("keeps the item to do and says why when done is refused", async () => {
		const t = setup({ hook: "run the linter first" });
		const text = await t.add({ ...WORK, completion: DONE });
		expect(text).toMatch(/B1 was added but is not done[^]*run the linter first/);
		expect(t.store().get("B1")!.state).toBe("todo");
	});

	it.each([
		["an unreadable completion", { completion: { summary: "x" } }],
		["a standard item", { size: "standard", completion: DONE }],
		["an ongoing item", { state: "ongoing", completion: DONE }],
	])("adds nothing for %s", async (_name, fields) => {
		const t = setup();
		await expect(t.add({ ...WORK, ...fields })).rejects.toThrow(/completion/);
		expect(t.store().get("B1")).toBeUndefined();
	});

	it("is refused for a subagent: its items are proposals", async () => {
		vi.stubEnv(PARENT_SESSION_ENV, "parent");
		const t = setup({ isSubagent: true });
		await expect(t.add({ ...WORK, completion: DONE })).rejects.toThrow(/does not take completion/);
	});
});
