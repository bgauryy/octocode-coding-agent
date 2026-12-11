import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registeredWorkspace, workspaceDb } from "../../src/storage/workspace-database.ts";
import { formatActor } from "../../src/octocode/backlog/status-line.ts";
import { startBacklogFeed } from "../../src/octocode/backlog/peers.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-status-line-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("actor names", () => {
	it("shortens raw UUIDs to #8-hex by default and resolves friendly actor names when provided", () => {
		const uuid = "01a24b10-29c3-70e8-8f7e-dc4685f4a720";
		expect(formatActor(undefined)).toBeUndefined();
		expect(formatActor("peer")).toBe("peer");
		expect(formatActor(uuid)).toBe("#01a24b10");
		expect(formatActor("01A24B10-29C3-70E8-8F7E...")).toBe("#01a24b10");
		expect(formatActor("octocode-agent-main-01a24b10")).toBe("#01a24b10");
		const resolve = (id: string) => (id === uuid ? "happy-starfish" : undefined);
		expect(formatActor(uuid, resolve)).toBe("happy-starfish");
	});
});

describe("the feed leaves the transcript alone", () => {
	it("appends no entry for a claim, done, close, reopen or state edit, from any actor", () => {
		const fake = fakeHost();
		const cwd = path.join(tmp, "repo");
		fs.mkdirSync(cwd, { recursive: true });
		const ctx = fakeCtx({ cwd, idle: false });
		const pokes: Array<() => void> = [];
		const follower = { subscribe: (poke: () => void) => (pokes.push(poke), () => undefined) };
		const feed = startBacklogFeed(fake.api, ctx, { isSubagent: false }, follower as never);
		const store = new BacklogStore(() => workspaceDb(cwd).agent, registeredWorkspace(cwd).id);
		const web = { id: "user", surface: "web" as const };
		const mine = { id: "session-test", surface: "tool" as const };
		const add = (title: string) =>
			store.add({ title, goal: "checkable", why: "needed", state: "todo", createdBy: "user" });
		add("One");
		add("Two");
		store.update("B1", { state: "ongoing" }, mine);
		store.update("B1", { note: "half way" }, mine);
		store.update(
			"B1",
			{
				state: "done",
				completion: {
					summary: "ok",
					verification: { status: "passed", summary: "ran" },
					files: [],
					operationKey: "k1",
				} as never,
			},
			mine,
		);
		store.update("B1", { state: "todo", note: "reopened: more to do" }, web);
		store.update("B2", { state: "backlog" }, web);
		store.update("B2", { close: { kind: "obsolete", text: "gone" } }, web);
		pokes[0]();
		feed.stop();
		expect(fake.entries).toEqual([]);
		// Nothing was sent to the model and no turn was asked for.
		expect(fake.sent).toEqual([]);
	});
});
