import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PathChangedPayload } from "../../../src/octocode/events/hook-lifecycle.ts";
import { registerChangeNotices } from "../../../src/octocode/team/change-notice/register.ts";
import { fakeCtx, fakeHost } from "../fake-host.ts";

/** fs.watch delivers asynchronously, and the stat backstop needs a new mtime: give both time. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

describe("change notices in a session", () => {
	let root: string;
	let clock: number;
	let host: ReturnType<typeof fakeHost>;
	let ctx: ReturnType<typeof fakeCtx>;
	let told: string[];
	let hooks: PathChangedPayload[];

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "change-session-")));
		fs.mkdirSync(path.join(root, "src"));
		fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
		fs.writeFileSync(path.join(root, "src/b.ts"), "export const b = 1;\n");
		clock = Date.now();
		told = [];
		hooks = [];
		host = fakeHost({ team: { changeNotices: true, relatedChangeNotices: false } });
		registerChangeNotices(
			host.api,
			{
				id: "me",
				members: () => [{ id: "me", locks: ["src/a.ts"] }] as never,
				editLog: () => ({ workspace: root, changes: () => [] }) as never,
				notice: (text: string) => told.push(text) > 0,
			},
			{
				isSubagent: true,
				env: { OCTOCODE_AGENT_DB: path.join(root, "agent.sqlite") },
				waiting: () => ({ agents: [], paths: [] }),
				shellTargets: (command, cwd) =>
					command.startsWith("touch ")
						? [path.resolve(cwd, command.slice(6))]
						: command === "npm install"
							? "unconfined"
							: [],
				hook: async (payload) => void hooks.push(payload),
				now: () => clock,
			},
		);
		ctx = fakeCtx({ cwd: root });
		await host.fire("session_start", { reason: "startup" }, ctx);
		await host.fire("agent_start", {}, ctx);
	});
	afterEach(async () => {
		await host.fire("session_shutdown", { reason: "quit" }, ctx);
		fs.rmSync(root, { recursive: true, force: true });
	});

	const outsideWrite = async (text: string) => {
		fs.appendFileSync(path.join(root, "src/a.ts"), text);
		await settle();
		clock = Date.now();
	};

	it("does not carry buffered writes into a replacement session in the same workspace", async () => {
		await outsideWrite("// first session");
		await host.fire("session_start", { reason: "startup" }, fakeCtx({ cwd: root }));
		await host.fire("agent_start", {}, ctx);
		await settle();
		expect(told).toEqual([]);
		expect(hooks).toEqual([]);
		await outsideWrite("// second session");
		await host.fire("turn_end", {}, ctx);
		await settle();
		expect(told).toHaveLength(1);
	});

	it("tells an outside write to a reserved path at the next step and fires PathChanged; a second one waits out the minute", async () => {
		await outsideWrite("// editor\n");
		await host.fire("turn_end", {}, ctx);
		await settle();
		expect(told).toEqual([
			"Changed under you: src/a.ts by the user or another process. Act only if you edit these paths.",
		]);
		expect(hooks).toEqual([
			{ path: "src/a.ts", actor: "outside", kind: "changed", relation: "held", held_path: "src/a.ts" },
		]);

		await outsideWrite("// again\n");
		await host.fire("turn_end", {}, ctx);
		expect(told).toHaveLength(1);

		clock += 61_000;
		await host.fire("turn_end", {}, ctx);
		await settle();
		expect(told).toHaveLength(2);
		expect(told[1]).toContain("src/a.ts");
		expect(hooks).toHaveLength(2);
	});

	it("tells an outside write made while its own bash writes another path", async () => {
		const call = { toolCallId: "t1", toolName: "bash", args: { command: "touch src/b.ts" } };
		await host.fire("tool_execution_start", call, ctx);
		await outsideWrite("// user\n");
		await host.fire("tool_execution_end", { ...call, isError: false }, ctx);
		await host.fire("turn_end", {}, ctx);
		expect(told).toEqual([
			"Changed under you: src/a.ts by the user or another process. Act only if you edit these paths.",
		]);
	});

	it("tells an outside edit made during its own unconfined command, marked with the command", async () => {
		const call = { toolCallId: "t3", toolName: "bash", args: { command: "npm install" } };
		await host.fire("tool_execution_start", call, ctx);
		await outsideWrite("// user\n");
		await host.fire("tool_execution_end", { ...call, isError: false }, ctx);
		await host.fire("turn_end", {}, ctx);
		await settle();
		expect(told).toEqual([
			"Changed under you: src/a.ts by the user or another process, while your `npm install` ran (did it write this? if not, someone else did). Act only if you edit these paths.",
		]);
		expect(hooks.map((hook) => hook.during)).toEqual(["npm install"]);
	});

	it("does not tell what its own bash writes to the reserved path", async () => {
		const call = { toolCallId: "t2", toolName: "bash", args: { command: "touch src/a.ts" } };
		await host.fire("tool_execution_start", call, ctx);
		fs.appendFileSync(path.join(root, "src/a.ts"), "// mine\n");
		await settle();
		clock = Date.now();
		await host.fire("tool_execution_end", { ...call, isError: false }, ctx);
		await host.fire("turn_end", {}, ctx);
		expect(told).toEqual([]);
	});
});
