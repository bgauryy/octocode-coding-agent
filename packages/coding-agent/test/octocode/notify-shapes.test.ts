import fs from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { openDatabase, timers } from "../../../db/src/api.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";
import { timerTool } from "../../src/octocode/native/tools/notify/tool.ts";
import type { ConditionDeps } from "../../src/octocode/timer/conditions/types.ts";
import { tmp } from "./helpers.ts";

function setup(children: string[]) {
	const root = tmp();
	const agent = openDatabase({
		file: path.join(root, "workspaces.db"),
		mirrorFile: path.join(root, "transcripts.db"),
		archiveDir: path.join(root, "archive"),
		privateParent: false,
	});
	const workspace = registeredWorkspace(root, agent).id;
	const tool = timerTool({
		db: () => agent,
		workspaceId: () => workspace,
		agent: () => "me",
		now: () => Date.UTC(2026, 10, 6, 12),
		deps: { agentEnd: () => undefined } as unknown as ConditionDeps,
		children: () => children,
		implicit: () => "",
		checkRefusal: async () => undefined,
		cronRefusal: async () => undefined,
		cronCap: () => 2,
		sessionUsd: () => 0,
		changed: () => undefined,
	});
	const ctx = { cwd: root, sessionManager: { getSessionId: () => "s1" } } as never;
	const run = (args: object) => tool.execute("c", { note: "n", ...args } as never, undefined, undefined, ctx);
	const accepted = (args: object) => Value.Check(tool.validationParameters!, { reason: "r", note: "n", ...args });
	const close = () => {
		agent.close();
		fs.rmSync(root, { recursive: true, force: true });
	};
	return { run, accepted, close, active: () => timers.activeCount(agent.db, "s1") };
}

describe("notify takes the shapes models send", () => {
	it.each([[{ op: "on", event: "check.result", filter: { job: "bash-1" } }]])("validates %j", (args) => {
		const t = setup([]);
		try {
			expect(t.accepted(args)).toBe(true);
			expect(t.accepted({ op: "set", bogus: 1 })).toBe(false);
		} finally {
			t.close();
		}
	});

	it.each([
		["on with a time", { op: "on", after: 30 }],
		["on time.due", { op: "on", event: "time.due", after: 30 }],
		["set with an event", { op: "set", event: "agent.ended", filter: { agent: "x" } }],
		["agent from the filter alone", { op: "on", filter: { agent: "x" } }],
		["command alone", { op: "on", filter: { command: "test -f a" } }],
		// What `set` does anyway: one wake after the delay, or repeats of `every`.
		["set after with once: true", { op: "set", after: 600, once: true }],
		["set every with once: false", { op: "set", every: 60, once: false }],
	])("sets a wait for %s", async (_name, args) => {
		const t = setup([]);
		try {
			await t.run(args);
			expect(t.active()).toBe(1);
		} finally {
			t.close();
		}
	});

	it("infers the only running child, and names the candidates otherwise", async () => {
		const one = setup(["kind-1"]);
		const two = setup(["a-1", "b-1"]);
		try {
			await one.run({ op: "on", event: "agent.ended" });
			expect(one.active()).toBe(1);
			await expect(two.run({ op: "on", event: "agent.ended" })).rejects.toThrow(/running: a-1, b-1/);
			expect(two.active()).toBe(0);
		} finally {
			one.close();
			two.close();
		}
	});

	it("answers a job filter with the reason nothing is set", async () => {
		const t = setup([]);
		try {
			const result = await t.run({ op: "on", event: "check.result", filter: { job: "bash-3" } });
			expect(JSON.stringify(result.content)).toMatch(/already notified when bash-3 ends/);
			expect(t.active()).toBe(0);
		} finally {
			t.close();
		}
	});

	it("reports covered and refused requests separately from new timers", async () => {
		const t = setup([]);
		try {
			const covered = { event: "check.result", filter: { job: "bash-3" } };
			const batch = async (items: object[]) =>
				(await t.run({ op: "on", note: undefined, reason: "test", items })).content[0];
			expect(await batch([covered, covered])).toMatchObject({
				text: expect.stringContaining("Set 0 of 2; 2 unchanged."),
			});
			expect(await batch([covered, { after: 60, note: "wake" }, {}])).toMatchObject({
				text: expect.stringContaining("Set 1 of 3; 1 unchanged; 1 refused."),
			});
			expect(t.active()).toBe(1);
			const result = await t.run({ op: "off", note: undefined, items: [{ all: true }, { all: true }] });
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Cancelled 1 of 2; 1 unchanged.") });
			expect(t.active()).toBe(0);
		} finally {
			t.close();
		}
	});

	it("still refuses a set with no time, and a once that contradicts its time", async () => {
		const t = setup([]);
		try {
			await expect(t.run({ op: "set" })).rejects.toThrow(/set needs after/);
			await expect(t.run({ op: "set", every: 60, once: true })).rejects.toThrow(/every repeats/);
			await expect(t.run({ op: "set", after: 60, once: false })).rejects.toThrow(/every repeats/);
			expect(t.active()).toBe(0);
		} finally {
			t.close();
		}
	});
});
