import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { backlogToolName } from "./backlog-fixture.ts";

let tmp: string;
let savedDb: string | undefined;

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-backlog-batch-")));
	savedDb = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});

afterEach(() => {
	closeSharedAgentDb();
	if (savedDb === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = savedDb;
	fs.rmSync(tmp, { recursive: true, force: true });
});

async function setup() {
	const fake = fakeHost();
	registerBacklog(fake.api, { commands: new Subcommands(), isSubagent: false });
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const tool = fake.tools.get("backlog");
	const text = async (params: Record<string, unknown>) =>
		(
			(await fake.tools
				.get(backlogToolName(params.op))
				.execute("id", params, undefined, undefined, fakeCtx({ cwd }))) as { content: Array<{ text: string }> }
		).content[0].text;
	for (const title of ["first", "second", "third"])
		await text({ op: "add", items: [{ title, goal: `${title} done`, why: `${title} needed`, state: "todo" }] });
	return { text, tool, plan: fake.tools.get("backlogPlan") };
}

const done = () => ({
	summary: "Implemented",
	files: [],
	verification: { status: "passed", summary: "Focused check passed" },
});

describe("backlog schema", () => {
	it("accepts type, parent and note on each items entry, as a single add does", async () => {
		const { text } = await setup();
		const out = await text({
			op: "add",
			why: "group work",
			state: "ongoing",
			items: [
				{ title: "Group", goal: "group done", type: "epic" },
				{ title: "Child", goal: "child done", parentId: "B4", note: "started" },
			],
		});
		expect(out).toMatch(/^Added 2 of 2\./);
		expect(out).not.toMatch(/Unknown items fields/);
		expect(await text({ op: "get", id: "B4" })).toMatch(/epic/i);
		await expect(text({ op: "edit", items: [{ id: "B4", state: "todo" }] })).rejects.toThrow(
			/B4 is an epic with items: its state follows them \(1 of its 1 items are not done\) \(open: B5\).*backlogPlan list underEpic B4/,
		);
	});

	it("records an entry added with its completion, and refuses one added as done without it", async () => {
		const { text } = await setup();
		const added = await text({
			op: "add",
			why: "record finished work",
			items: [
				{ title: "Finished", goal: "finished done", completion: done() },
				{ title: "Missing result", goal: "missing done", state: "done" },
			],
		});
		expect(added).toMatch(/^Added 1 of 2; 1 refused\./);
		expect(added).toMatch(
			/"Missing result": refused - backlogPlan does not finish an item: use backlog with op done and its completion\./,
		);
		expect(added).not.toMatch(/Unknown items fields/);
		expect(added).toMatch(/^Updated B4 \[done/m);
		// Added, then finished: the store still asks every done for its completion.
		await text({ op: "add", items: [{ why: "record finished work", title: "Later", goal: "later done" }] });
		await expect(text({ op: "done", id: "B5" })).rejects.toThrow(/Done needs completion/);
		expect(await text({ op: "done", id: "B5", completion: done() })).toMatch(/^Updated B5 \[done/);
	});

	it("refuses an add without why", async () => {
		const { text } = await setup();
		await expect(text({ op: "add", items: [{ title: "x", goal: "g" }] })).rejects.toThrow(/add needs why/);
	});
});

describe("backlog batch get", () => {
	it("returns each item's record and a not-found row for an unknown id", async () => {
		const { text } = await setup();
		const out = await text({ op: "get", id: "B1, B99,B3" });
		expect(out).toContain("B1");
		expect(out).toContain("first");
		expect(out).toContain("third");
		expect(out).toMatch(/B99: refused - No backlog item B99\./);
		expect(out).not.toContain("second");
	});

	it("shows the get form and refuses a write batch used as a read", async () => {
		const { tool, text } = await setup();
		expect(tool.parameters.properties.items.description).toMatch(/writes only/i);
		await expect(text({ op: "get", items: [{ id: "B1" }] })).rejects.toThrow(/get does not take items.*B1,B2/);
		expect(await text({ op: "get", id: "B1,B2" })).toMatch(/first[\s\S]*second/);
	});

	it("takes ids as an array, one item or several", async () => {
		const { text } = await setup();
		const out = await text({ op: "get", ids: ["B1", "B99", "B3"] });
		expect(out).toContain("first");
		expect(out).toContain("third");
		expect(out).toMatch(/B99: refused - No backlog item B99\./);
		expect(out).not.toContain("second");
		expect(await text({ op: "get", ids: ["B2"] })).toContain("second");
		await expect(text({ op: "get", ids: [] })).rejects.toThrow(/get needs an id.*or several/);
	});

	it("lists the items ids names, in any state", async () => {
		const { text } = await setup();
		const out = await text({ op: "list", ids: ["B1", "B3"] });
		expect(out).toContain("first");
		expect(out).toContain("third");
		expect(out).not.toContain("second");
	});

	it("keeps the single form unchanged", async () => {
		const { text } = await setup();
		expect(await text({ op: "get", id: "B2" })).toContain("second");
		await expect(text({ op: "get", id: "B99" })).rejects.toThrow(/No backlog item B99/);
	});
});

describe("backlogPlan batch edit", () => {
	it("applies the entries it can and reports the stale one with its reason", async () => {
		const { text } = await setup();
		const out = await text({
			op: "edit",
			items: [
				{ id: "B1", note: "progress on first" },
				{ id: "B2", version: 999, note: "stale" },
				{ id: "B3", state: "ongoing" },
			],
		});
		expect(out.split("\n")[0]).toBe("Updated 2 of 3; 1 refused.");
		expect(out).toMatch(/B2: refused - .*changed elsewhere/);
		expect(await text({ op: "get", id: "B1" })).toContain("progress on first");
		expect(await text({ op: "get", id: "B2" })).not.toContain("stale");
		expect(await text({ op: "get", id: "B3" })).toContain("ongoing");
	});

	it("enforces why and goal on a batch claim", async () => {
		const { text } = await setup();
		await text({ op: "add", items: [{ title: "bare", why: "w", goal: "g" }] });
		const out = await text({
			op: "edit",
			items: [
				{ id: "B4", state: "ongoing", goal: " " },
				{ id: "B1", state: "ongoing" },
			],
		});
		expect(out.split("\n")[0]).toBe("Updated 1 of 2; 1 refused.");
		expect(out).toMatch(/B4: refused - .*goal/);
	});

	it("finishes no item in a batch: done is one backlog call per item, each with its completion", async () => {
		const { text } = await setup();
		const edit = text({
			op: "edit",
			items: [
				{ id: "B1", state: "done" },
				{ id: "B2", completion: done() },
			],
		});
		await expect(edit).rejects.toThrow(/^Updated 0 of 2; 2 refused\./);
		await expect(edit).rejects.toThrow(/B1: refused - backlogPlan does not finish an item: use backlog with op done/);
		await expect(edit).rejects.toThrow(/B2: refused - backlogPlan does not take completion: use backlog with op done/);
		await expect(text({ op: "done", id: "B1" })).rejects.toThrow(/completion/i);
		expect(await text({ op: "done", id: "B2", completion: done() })).toMatch(/^Updated B2 \[done/);
	});

	it("refuses unknown entry fields per entry and mixing with a top-level id", async () => {
		const { text } = await setup();
		const out = await text({
			op: "edit",
			items: [
				{ id: "B1", bogus: 1 },
				{ id: "B2", note: "ok" },
			],
		});
		expect(out).toMatch(/B1: refused - Unknown items fields: bogus/);
		expect(out.split("\n")[0]).toBe("Updated 1 of 2; 1 refused.");
		await expect(text({ op: "edit", id: "B1", items: [{ id: "B2", note: "x" }] })).rejects.toThrow(
			/edit with items takes no id beside them/,
		);
	});

	it("takes a single edit's item fields in an entry", async () => {
		const { text } = await setup();
		const out = await text({ op: "edit", items: [{ id: "B2", priority: "p1", dependsOn: ["B1"] }] });
		expect(out).not.toContain("refused");
		expect(await text({ op: "get", id: "B2" })).toMatch(/p1/);
	});

	it("keeps the single note and edit unchanged", async () => {
		const { text } = await setup();
		expect(await text({ op: "note", id: "B1", note: "single" })).toMatch(/^Updated B1/);
		await expect(text({ op: "edit", items: [{ id: "B1" }] })).rejects.toThrow(/edit needs something to change/);
	});
});

describe("backlog items entry op", () => {
	it("accepts an entry op equal to the call's op and still refuses a different one", async () => {
		const { text } = await setup();
		const out = await text({
			op: "note",
			items: [
				{ id: "B1", op: "note", note: "same" },
				{ id: "B2", op: "done", note: "other" },
			],
		});
		expect(out).not.toMatch(/B1: refused/);
		expect(out).toMatch(/B2: refused - Unknown items fields: op/);
	});
});
