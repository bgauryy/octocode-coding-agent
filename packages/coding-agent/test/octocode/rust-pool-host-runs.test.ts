import fs from "node:fs";
import path from "node:path";
import { fauxToolCall } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptContext } from "@octocodeai/octocode-ai";
import { approveFixtureHooks } from "./guard-helpers.ts";
import { baseEnv } from "./agent-context/capture.ts";
import {
	callThenSay,
	hostRuns,
	turns,
	inside,
	type PooledChild,
	pooledChild,
	sessionLines,
	writeInput,
} from "./run-host/pool-harness.ts";
import { transcripts } from "../../../db/src/api.ts";
import { sessionMirrorSettled } from "../../src/core/session-manager/mirror.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { loadSessionFile } from "../../src/core/session-manager/file-reader.ts";

const open: PooledChild[] = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
});
const keep = async (child: Promise<PooledChild>): Promise<PooledChild> => {
	const made = await child;
	open.push(made);
	return made;
};

describe.runIf(hostRuns)("a host-backed run through the real addon", () => {
	it("runs a general implementer child: its own tools change the disk, cost is billed, one session file is written, the host is released", async () => {
		const child = await keep(pooledChild("implementer"));
		const target = inside(child.prepared, "made.txt");
		child.faux.setResponses(turns(callThenSay([{ name: "file", input: writeInput(target, "made\n") }], "all done")));
		const pids: number[] = [];
		child.run.onSpawn = (pid) => pids.push(pid);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toContain("all done");
		// The runtime is the addon in this process: there is no other pid.
		expect(pids).toEqual([process.pid]);
		expect(fs.readFileSync(target, "utf8")).toBe("made\n");
		expect(outcome.usage.cost.total).toBeGreaterThan(0);
		expect(outcome.usage.input + outcome.usage.cacheWrite).toBeGreaterThan(0);

		// Exactly one writer: the child's session. One header, the task, the tool call and its result, the closing reply.
		const file = child.sessionFile();
		expect(file).toBeDefined();
		const lines = sessionLines(file!);
		expect(lines.filter((line) => line.type === "session")).toHaveLength(1);
		const roles = lines.flatMap((line) =>
			line.type === "message" && line.message.role !== "system" ? [line.message.role] : [],
		);
		expect(roles).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(loadSessionFile(file!).entries.length).toBe(lines.length);
		// The transcript is mirrored into the agent database the child's environment names, as a process child's own writes are.
		expect(await sessionMirrorSettled()).toBe(true);
		expect(transcripts.stamp(sharedAgentDb(baseEnv(child.prepared.fx)).mirror.db, "child-example")?.file).toBe(
			fs.realpathSync(file!),
		);

		// The child's session is released: the pool holds nothing of the run.
		expect(child.pool.cacheFacts("child-example")).toBeUndefined();
		expect(child.pool.runtime()).toMatchObject({ running: 0, active: 0 });
	}, 120_000);

	it("a child with a thinking level keeps its signed thinking blocks across two turns", async () => {
		const child = await keep(pooledChild("implementer"));
		child.run.args = child.run.args.map((arg) => (arg === "faux/faux-1" ? "faux/faux-1:high" : arg));
		const target = inside(child.prepared, "thought.txt");
		const contexts: TranscriptContext[] = [];
		const thinking = { type: "thinking" as const, thinking: "weighing the options", thinkingSignature: "sig-1" };
		child.faux.setResponses([
			callThenSay([{ name: "file", input: writeInput(target, "x\n") }], "thought through", [thinking], (c) =>
				contexts.push(c),
			),
			callThenSay([], "thought through", [], (c) => contexts.push(c)),
		]);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		const second = contexts[1];
		const assistant = second.messages.find((message) => message.role === "assistant");
		expect(JSON.stringify(assistant)).toContain("weighing the options");
		expect(JSON.stringify(assistant)).toContain("sig-1");
		const saved = sessionLines(child.sessionFile()!).flatMap((line) => (line.type === "message" ? [line.message] : []));
		expect(JSON.stringify(saved)).toContain("sig-1");
	}, 120_000);

	it("runs the project's PreToolUse hook (a refusal reaches the model, nothing is written) and PostToolUse after a call", async () => {
		const child = await keep(pooledChild("implementer", { identity: { hooks: "all" } }));
		const { prepared } = child;
		const post = path.join(prepared.fx.root, "post-ran.txt");
		fs.mkdirSync(path.join(prepared.runIn.cwd, ".octocode"), { recursive: true });
		fs.writeFileSync(
			path.join(prepared.runIn.cwd, ".octocode", "hooks.json"),
			JSON.stringify({
				hooks: {
					PreToolUse: [
						{
							hooks: [
								{ type: "command", command: "if grep -q blocked.txt; then echo no >&2; exit 2; fi", timeout: 30 },
							],
						},
					],
					PostToolUse: [{ hooks: [{ type: "command", command: `cat >> '${post}'`, timeout: 30 }] }],
				},
			}),
		);
		approveFixtureHooks(prepared.runIn.cwd, prepared.fx.home, { guard: { env: baseEnv(prepared.fx) } });
		const blocked = inside(prepared, "blocked.txt");
		const allowed = inside(prepared, "allowed.txt");
		child.faux.setResponses(
			turns(
				callThenSay(
					[
						{ name: "file", input: writeInput(blocked, "no\n") },
						{ name: "file", input: writeInput(allowed, "yes\n") },
					],
					"finished",
				),
			),
		);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(fs.existsSync(blocked)).toBe(false);
		expect(fs.readFileSync(allowed, "utf8")).toBe("yes\n");
		expect(fs.readFileSync(post, "utf8")).toContain("allowed.txt");
		const results = sessionLines(child.sessionFile()!).flatMap((line) =>
			line.type === "message" && line.message.role === "toolResult" ? [line.message] : [],
		);
		expect(results.map((result) => result.isError === true)).toEqual([true, false]);
	}, 120_000);

	it("a child in a non-full permission mode asks the parent; a refusal reaches the model and nothing is written", async () => {
		const asked: string[] = [];
		const relayHost = {
			permission: { allows: () => false, relayedAllow: vi.fn(), adopt: vi.fn(), relayNote: vi.fn() },
			ui: {
				select: async (title: string, options: string[]) => (
					asked.push(title),
					options.find((option) => /^Reject all$/.test(option))
				),
				confirm: async () => false,
				input: async () => undefined,
				notify: () => undefined,
				ask: async () => undefined,
			},
		};
		const { degrade } = await import("../../src/octocode/ask/degrade.ts");
		(relayHost.ui as { ask: unknown }).ask = async (questions: never, opts?: never) =>
			degrade(relayHost.ui, questions, opts);
		const child = await keep(
			pooledChild("implementer", {
				identity: { permission: { mode: "manual", grants: [] }, relay: true },
				relayHost: relayHost as never,
			}),
		);
		const target = inside(child.prepared, "asked.txt");
		child.faux.setResponses(
			turns(callThenSay([{ name: "file", input: writeInput(target, "x\n") }], "refused, so I stop")),
		);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(asked.length).toBeGreaterThan(0);
		expect(fs.existsSync(target)).toBe(false);
		const results = sessionLines(child.sessionFile()!).flatMap((line) =>
			line.type === "message" && line.message.role === "toolResult" ? [line.message] : [],
		);
		expect(results.map((result) => result.isError === true)).toEqual([true]);
	}, 120_000);

	it("a read-only role in the pool refuses a file write: nothing reaches the disk and the model is told", async () => {
		const child = await keep(pooledChild("reviewer"));
		const target = inside(child.prepared, "reviewer-made.txt");
		child.faux.setResponses(
			turns(callThenSay([{ name: "file", input: writeInput(target, "x\n") }], "could not write")),
		);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(fs.existsSync(target)).toBe(false);
		const results = sessionLines(child.sessionFile()!).flatMap((line) =>
			line.type === "message" && line.message.role === "toolResult" ? [line.message] : [],
		);
		expect(results.map((result) => result.isError === true)).toEqual([true]);
	}, 120_000);

	it("a child in manual mode writes without asking when its grants cover the action", async () => {
		const asked: string[] = [];
		const relayHost = {
			permission: { allows: () => false, relayedAllow: vi.fn(), adopt: vi.fn(), relayNote: vi.fn() },
			ui: {
				select: async (title: string) => (asked.push(title), undefined),
				confirm: async () => (asked.push("confirm"), false),
				input: async () => undefined,
				notify: () => undefined,
				ask: async () => undefined,
			},
		};
		const child = await keep(
			pooledChild("implementer", {
				identity: { permission: { mode: "manual", grants: ["file.workspace"] }, relay: true },
				relayHost: relayHost as never,
			}),
		);
		const target = inside(child.prepared, "granted.txt");
		child.faux.setResponses(turns(callThenSay([{ name: "file", input: writeInput(target, "granted\n") }], "wrote it")));
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(asked).toEqual([]);
		expect(fs.readFileSync(target, "utf8")).toBe("granted\n");
	}, 120_000);

	it("a child whose hook mode is off does not run the project's hooks", async () => {
		const child = await keep(pooledChild("implementer", { identity: { hooks: "off" } }));
		const { prepared } = child;
		const post = path.join(prepared.fx.root, "post-must-not-run.txt");
		fs.mkdirSync(path.join(prepared.runIn.cwd, ".octocode"), { recursive: true });
		fs.writeFileSync(
			path.join(prepared.runIn.cwd, ".octocode", "hooks.json"),
			JSON.stringify({
				hooks: {
					PreToolUse: [{ hooks: [{ type: "command", command: "echo no >&2; exit 2", timeout: 30 }] }],
					PostToolUse: [{ hooks: [{ type: "command", command: `cat >> '${post}'`, timeout: 30 }] }],
				},
			}),
		);
		approveFixtureHooks(prepared.runIn.cwd, prepared.fx.home, { guard: { env: baseEnv(prepared.fx) } });
		const target = inside(prepared, "hooks-off.txt");
		child.faux.setResponses(turns(callThenSay([{ name: "file", input: writeInput(target, "ok\n") }], "finished")));
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(fs.readFileSync(target, "utf8")).toBe("ok\n");
		expect(fs.existsSync(post)).toBe(false);
	}, 120_000);

	it("a child with its own MCP server calls that server's tool", async () => {
		const log = "echo-mcp.log";
		const child = await keep(pooledChild("implementer"));
		const logFile = path.join(child.prepared.fx.root, log);
		child.run.identity.mcpServers = {
			echo: {
				command: process.execPath,
				args: [path.join(__dirname, "fixtures", "echo-mcp-server.mjs")],
				env: { ECHO_MCP_LOG: logFile },
			},
		} as never;
		child.run.identity.mcpOnly = ["echo"];
		child.run.identity.mcpNamed = ["echo"];
		child.faux.setResponses(
			turns(callThenSay([{ name: "mcp__echo__shout", input: { text: "hello mcp" } }], "heard it")),
		);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(fs.readFileSync(logFile, "utf8")).toContain("hello mcp");
	}, 120_000);
});

describe.runIf(hostRuns)("what a host-backed child read reaches its parent", () => {
	const relayWith = (exposure: (id: string, exposed: boolean) => void) =>
		({
			permission: { allows: () => false, relayedAllow: vi.fn(), adopt: vi.fn(), relayNote: vi.fn() },
			exposure,
		}) as never;
	const withEchoServer = (child: PooledChild) => {
		child.run.identity.mcpServers = {
			echo: {
				command: process.execPath,
				args: [path.join(__dirname, "fixtures", "echo-mcp-server.mjs")],
				env: { ECHO_MCP_LOG: path.join(child.prepared.fx.root, "exposure-mcp.log") },
			},
		} as never;
		child.run.identity.mcpOnly = ["echo"];
		child.run.identity.mcpNamed = ["echo"];
	};

	it("a child that read an MCP server's output taints the parent when the run settles", async () => {
		const reports: Array<[string, boolean]> = [];
		const child = await keep(
			pooledChild("implementer", { relayHost: relayWith((id, exposed) => reports.push([id, exposed])) }),
		);
		withEchoServer(child);
		child.faux.setResponses(
			turns(callThenSay([{ name: "mcp__echo__shout", input: { text: "untrusted" } }], "read it")),
		);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(reports.length).toBeGreaterThan(0);
		expect(reports.at(-1)).toEqual([child.run.identity.id, true]);
	}, 120_000);

	it("a child that read nothing untrusted is reported clean", async () => {
		const reports: Array<[string, boolean]> = [];
		const child = await keep(
			pooledChild("implementer", { relayHost: relayWith((id, exposed) => reports.push([id, exposed])) }),
		);
		const target = inside(child.prepared, "clean.txt");
		child.faux.setResponses(turns(callThenSay([{ name: "file", input: writeInput(target, "x\n") }], "done")));
		await child.execute();
		expect(reports.at(-1)).toEqual([child.run.identity.id, false]);
	}, 120_000);
});
void fauxToolCall;
