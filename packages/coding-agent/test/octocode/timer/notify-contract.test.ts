import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase, timers } from "../../../../db/src/api.ts";
import { registeredWorkspace } from "../../../src/storage/workspace-database.ts";
import { timerTool } from "../../../src/octocode/native/tools/notify/tool.ts";
import type { ConditionDeps } from "../../../src/octocode/timer/conditions/types.ts";
import { tmp } from "../helpers.ts";

function setup(knownAgent?: (name: string) => boolean) {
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
		deps: { agentEnd: () => undefined, item: () => ({}) } as unknown as ConditionDeps,
		children: () => ["a-1", "b-1"],
		...(knownAgent ? { knownAgent } : {}),
		jobs: () => [{ id: "bash-7", pid: 4242, log: "/tmp/x.log", command: "yarn run build" }],
		implicit: () => "",
		checkRefusal: async () => undefined,
		cronRefusal: async () => undefined,
		cronCap: () => 2,
		sessionUsd: () => 0,
		changed: () => undefined,
	});
	const ctx = { cwd: root, sessionManager: { getSessionId: () => "s1" } } as never;
	const run = (args: object) => tool.execute("c", args as never, undefined, undefined, ctx);
	const text = (result: Awaited<ReturnType<typeof run>>) => JSON.stringify(result.content);
	const close = () => {
		agent.close();
		fs.rmSync(root, { recursive: true, force: true });
	};
	const rows = () => timers.forSession(agent.db, "s1");
	return { run, text, close, rows, active: () => timers.activeCount(agent.db, "s1") };
}

describe("notify: the natural call works", () => {
	it("takes the note from the reason on set and on", async () => {
		const t = setup();
		try {
			await t.run({ op: "set", after: 60, reason: "check the build" });
			await t.run({ op: "on", event: "agent.ended", filter: { agent: "a-1" }, reason: "collect a-1" });
			expect(
				t
					.rows()
					.map((row) => row.note)
					.sort(),
			).toEqual(["check the build", "collect a-1"]);
		} finally {
			t.close();
		}
	});

	it("says reason is the note's default when neither is written, and the schema holds one on example", async () => {
		const t = setup();
		try {
			await expect(t.run({ op: "on", event: "agent.ended", filter: { agent: "a-1" } })).rejects.toThrow(
				/on needs a note or a reason/,
			);
			expect(t.active()).toBe(0);
			await t.run({ op: "on", event: "agent.ended", filter: { agent: "a-1" }, reason: "collect a-1" });
			expect(t.rows().map((row) => row.note)).toEqual(["collect a-1"]);
		} finally {
			t.close();
		}
		const { timerTool: build } = await import("../../../src/octocode/native/tools/notify/tool.ts");
		const description = build({} as never).description;
		// The description names each event's filter keys instead of carrying a worked example.
		expect(description).toContain("agent.ended agent");
		expect(description.match(/Example:/g) ?? []).toHaveLength(0);
		// No `job` filter key: jobs and children wake the session unasked, which the description says in the plural.
		expect(description).not.toMatch(/\bjob\b/);
	});

	it("names the exact call for agent.ended without an agent when several run", async () => {
		const t = setup();
		try {
			await expect(t.run({ op: "on", event: "agent.ended", reason: "r" })).rejects.toThrow(
				/filter: \{ agent: "a-1" \}/,
			);
			expect(t.active()).toBe(0);
		} finally {
			t.close();
		}
	});

	it("refuses to wait for an agent nobody knows, which would never end, and takes a running child or a known peer", async () => {
		const t = setup((name) => name === "peer-1");
		const on = (agent: string) => t.run({ op: "on", event: "agent.ended", filter: { agent }, reason: "r" });
		try {
			await expect(on("none")).rejects.toThrow(/No agent none .*a-1, b-1.*Nothing was set/);
			expect(t.active()).toBe(0);
			await on("a-1");
			await on("peer-1");
			expect(t.active()).toBe(2);
		} finally {
			t.close();
		}
	});

	it("reads items: [ref] as filter.ref of item.state", async () => {
		const t = setup();
		try {
			await t.run({ op: "on", event: "item.state", filter: { state: "done" }, items: ["B12"], reason: "wait B12" });
			const [row] = t.rows();
			expect(t.rows()).toHaveLength(1);
			expect(row?.condition_kind).toBe("item");
			expect(JSON.parse(row?.condition ?? "{}")).toMatchObject({ ref: "B12", state: "done" });
		} finally {
			t.close();
		}
	});

	it.each(["set", "off"])("names the op when items holds ids on %s", async (op) => {
		const t = setup();
		try {
			await expect(t.run({ op, items: ["B12"], reason: "r" })).rejects.toThrow(
				new RegExp(`^${op} items holds objects`),
			);
		} finally {
			t.close();
		}
	});

	it("names the exact call for item.state without a ref", async () => {
		const t = setup();
		try {
			await expect(t.run({ op: "on", event: "item.state", filter: { state: "done" }, reason: "r" })).rejects.toThrow(
				/filter: \{ ref: "B12", state: "done" \}/,
			);
		} finally {
			t.close();
		}
	});

	it("answers a poll of a job already notified with a no-op success", async () => {
		const t = setup();
		try {
			const result = await t.run({
				op: "on",
				event: "check.result",
				filter: { command: "kill -0 4242" },
				reason: "wait for the build",
			});
			expect(t.text(result)).toMatch(/already notified when bash-7 ends/);
			expect(t.active()).toBe(0);
		} finally {
			t.close();
		}
	});
});
