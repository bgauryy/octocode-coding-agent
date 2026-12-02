import type * as ChildProcessModule from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostPortRegistry } from "../../src/core/rust-core/host-ports.ts";
import { loadSessionFile } from "../../src/core/session-manager/file-reader.ts";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import { childSession, childSessionFile } from "../../src/octocode/subagents/process/session.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";
import { prepareChild, type PreparedChild } from "./agent-context/capture.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";
import {
	callThenSay,
	hostRuns,
	inside,
	pooledChild,
	sessionLines,
	turns,
	writeInput,
} from "./run-host/pool-harness.ts";

// The seam a process child is started through: every child process of this test file is counted here.
const spawned = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcessModule>();
	return {
		...actual,
		spawn: ((...args: Parameters<typeof actual.spawn>) => {
			spawned.calls.push([args[0], ...((args[1] as string[] | undefined) ?? [])]);
			return actual.spawn(...args);
		}) as typeof actual.spawn,
	};
});

const prepared: PreparedChild[] = [];
const pools: RustPoolExecutor[] = [];
afterEach(async () => {
	for (const pool of pools.splice(0)) await pool.close();
	for (const each of prepared.splice(0)) each.cleanup();
});

describe.runIf(hostRuns)("many host-backed runs in one process", () => {
	it.each([1, 20, 100])(
		"%i children started at once all run in this process, each with its own session file",
		async (count) => {
			const { faux, feature } = fauxModel();
			const children: Array<{ prepared: PreparedChild; run: ChildRun }> = [];
			for (let n = 0; n < count; n++) {
				const one = await prepareChild("lean", "lean");
				prepared.push(one);
				children.push({ prepared: one, run: childRunOf(one) });
			}
			const owners = new WeakMap<ChildRun, PreparedChild>();
			for (const child of children) owners.set(child.run, child.prepared);
			const pool = new RustPoolExecutor({
				hostPorts: new HostPortRegistry(),
				runHostParent: (run) => hostParentOf(owners.get(run)!, feature),
			});
			pools.push(pool);
			// The pool is the process's own: every child's folder shares the one foreground session.
			setCurrentSession("parent-session-example", children[0].prepared.fx.cwd);
			// Each reply reads its own context, so the queue serves the children in any order.
			const reply = (name: string) => callThenSay([{ name: "file", input: writeInput(name, "mine\n") }], "finished");
			faux.setResponses(
				Array.from({ length: count * 2 }, () => (context) => {
					// The file each child writes is named by its own task folder: the context carries its cwd in the task text.
					return reply(path.join(findCwd(context), "mine.txt"))(context);
				}),
			);
			const before = spawned.calls.length;
			// The seam is live: a process started here is seen.
			(await import("node:child_process")).spawn(process.execPath, ["-e", ""]);
			expect(spawned.calls.length).toBe(before + 1);
			const pids = new Set<number>();
			for (const child of children) child.run.onSpawn = (pid) => pids.add(pid);
			const outcomes = await Promise.all(children.map((child) => pool.execute(child.run)));
			// All of them share the one runtime of this process: no pool process of its own.
			expect([...pids]).toEqual([process.pid]);

			expect(outcomes.every((outcome) => outcome.error === undefined && outcome.text.includes("finished"))).toBe(true);
			// No child process: nothing was started through the spawn seam as an RPC child.
			expect(spawned.calls.slice(before + 1).filter((call) => call.includes("rpc"))).toEqual([]);
			const files = children.map((child) => childSessionFile(childSession(child.run.identity)));
			expect(files.every((file) => file !== undefined)).toBe(true);
			expect(new Set(files).size).toBe(count);
			for (const file of files) {
				const lines = sessionLines(file!);
				expect(lines.filter((line) => line.type === "session")).toHaveLength(1);
				expect(loadSessionFile(file!).entries.length).toBe(lines.length);
			}
			for (const child of children) {
				expect(fs.readFileSync(path.join(child.prepared.runIn.cwd, "mine.txt"), "utf8")).toBe("mine\n");
			}
		},
		300_000,
	);
});

/** The working folder a scripted child names in its task (`cwd` of its run), found in the context's first user message. */
function findCwd(context: { messages: Array<{ role: string; content?: unknown }> }): string {
	const text = JSON.stringify(context.messages.filter((message) => message.role === "user"));
	const match = /\/[^"\\ ]*\/project/.exec(text);
	if (!match) throw new Error("no working folder in the task");
	return match[0];
}

describe.runIf(hostRuns)("a host-backed run's lifecycle", () => {
	it("a resumed child continues its saved conversation in the same file, which only the runtime writes", async () => {
		const child = await pooledChild("implementer");
		prepared.push(child.prepared);
		pools.push(child.pool);
		const target = inside(child.prepared, "first.txt");
		child.faux.setResponses(turns(callThenSay([{ name: "file", input: writeInput(target, "1\n") }], "first done")));
		await child.execute();
		const file = child.sessionFile()!;
		const afterFirst = fs.readFileSync(file, "utf8");

		let secondContext: string | undefined;
		child.faux.setResponses([
			(context) => ((secondContext = JSON.stringify(context.messages)), fauxAssistantMessage("second done")),
		]);
		child.run.task = "Carry on from where you stopped.";
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		// The model saw the first conversation, then the new task.
		expect(secondContext).toContain("first done");
		expect(secondContext).toContain("Carry on from where you stopped.");
		// Same file, appended to: the first run's lines are untouched and no second file exists.
		const after = fs.readFileSync(file, "utf8");
		expect(after.startsWith(afterFirst)).toBe(true);
		expect(child.sessionFile()).toBe(file);
		// Only the runtime's records: the host's session opened on the file adds none (a start-up record of its own would
		// be a second writer).
		expect(new Set(sessionLines(file).map((line) => line.type))).toEqual(
			new Set(["session", "session_info", "message"]),
		);
		const roles = sessionLines(file).flatMap((line) => (line.type === "message" ? [line.message.role] : []));
		expect(roles).toEqual(["user", "assistant", "toolResult", "assistant", "user", "assistant"]);
		expect(sessionLines(file).filter((line) => line.type === "session")).toHaveLength(1);
		const ids = sessionLines(file).flatMap((line) => (typeof line.id === "string" ? [line.id] : []));
		expect(new Set(ids).size).toBe(ids.length);
	}, 120_000);

	it("a resumed child's file holds what before_agent_start added to its task, written by the runtime alone", async () => {
		const note = "A reminder added when the run starts.";
		let adding = false;
		const child = await pooledChild("implementer", {
			features: [
				(api) => {
					api.bus.on("before_agent_start", () =>
						adding ? { message: { customType: "run-reminder", content: note, display: false } } : undefined,
					);
				},
			],
		});
		prepared.push(child.prepared);
		pools.push(child.pool);
		child.faux.setResponses([fauxAssistantMessage("first done")]);
		await child.execute();
		const file = child.sessionFile()!;

		adding = true;
		let secondContext: string | undefined;
		child.faux.setResponses([
			(context) => ((secondContext = JSON.stringify(context.messages)), fauxAssistantMessage("second done")),
		]);
		child.run.task = "Carry on.";
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		// The model saw the reminder, and so does the file: a third run would replay what the model was told.
		expect(secondContext).toContain(note);
		const written = JSON.stringify(sessionLines(file));
		expect(written).toContain(note);
		expect(written).toContain("Carry on.");
		const ids = sessionLines(file).flatMap((line) => (typeof line.id === "string" ? [line.id] : []));
		expect(new Set(ids).size).toBe(ids.length);
	}, 120_000);

	it("a run whose start gate fails releases its host and its place among the siblings", async () => {
		const child = await pooledChild("implementer");
		prepared.push(child.prepared);
		pools.push(child.pool);
		const exited = vi.fn();
		child.run.exited = exited;
		child.run.ready = async () => {
			throw new Error("stagger gate failed");
		};
		await expect(child.execute()).rejects.toThrow(/stagger gate failed/);
		expect(exited).toHaveBeenCalledTimes(1);
		// Released: the run answers as a run that never had a host does.
		const answer = (runId: string) =>
			new Promise<{ ok: boolean; error?: unknown }>((resolve) => {
				void child.registry.dispatch(
					{ type: "host_call", callId: `probe-${runId}`, runId, port: "model.stream", payload: {} as never },
					(frame) => (frame.type === "host_reply" ? (resolve(frame), true) : true),
				);
			});
		const failed = await answer("child-example-1");
		expect(failed.ok).toBe(false);
		expect(failed).toEqual({ ...(await answer("never-started-1")), callId: expect.anything() });
	}, 120_000);

	it("a stopped run settles as cancelled, releases its host, and writes the transcript it had", async () => {
		const child = await pooledChild("implementer");
		prepared.push(child.prepared);
		pools.push(child.pool);
		const stop = new AbortController();
		child.run.signal = stop.signal;
		let started!: () => void;
		const inFlight = new Promise<void>((resolve) => (started = resolve));
		child.faux.setResponses([
			async (_context, options) => {
				started();
				await new Promise<void>((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				return fauxAssistantMessage("late");
			},
		]);
		const outcome = child.execute();
		const rejected = expect(outcome).rejects.toThrow(/cancelled/);
		await inFlight;
		stop.abort();
		await rejected;
		const reply = await new Promise<{ ok: boolean }>((resolve) => {
			void child.registry.dispatch(
				{
					type: "host_call",
					callId: "after-stop",
					runId: "child-example-1",
					port: "model.stream",
					payload: {} as never,
				},
				(frame) => (frame.type === "host_reply" ? (resolve(frame), true) : true),
			);
		});
		expect(reply.ok).toBe(false);
	}, 120_000);
});
