import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const children: FakeChild[] = [];

class FakeChild extends EventEmitter {
	pid = 4000 + children.length;
	stdin = new PassThrough();
	stdout = new PassThrough();
	stderr = new PassThrough();
	kill = vi.fn(() => true);
	unref = vi.fn();
	constructor(tracked = true) {
		super();
		if (tracked) children.push(this);
	}
	ready() {
		this.stdout.write(`${JSON.stringify({ type: "rpc_ready" })}\n`);
	}
	exit(code = 1) {
		this.emit("exit", code, null);
		this.emit("close", code, null);
	}
}

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	// Only the supervised children count: `adoptTree` also spawns a `/bin/sh` helper through this module.
	spawn: vi.fn((command: string) => new FakeChild(command === "node")),
}));

const { StartGate, MAX_STARTING_CHILDREN, withStartSlot } =
	await import("../../src/octocode/subagents/process/start-gate.ts");
const { superviseChild } = await import("../../src/octocode/subagents/process/supervise.ts");

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("StartGate", () => {
	it("admits at most the limit, first come first served", async () => {
		const gate = new StartGate(2);
		const order: number[] = [];
		const releases: Array<() => void> = [];
		for (let i = 0; i < 6; i++)
			void gate.acquire().then((release) => {
				order.push(i);
				releases.push(release);
			});
		await tick();
		expect(order).toEqual([0, 1]);
		releases[0]();
		releases[0]();
		await tick();
		expect(order).toEqual([0, 1, 2]);
		releases[1]();
		releases[2]();
		await tick();
		expect(order).toEqual([0, 1, 2, 3, 4]);
	});

	it("an aborted wait leaves the queue without taking a slot", async () => {
		const gate = new StartGate(1);
		const first = await gate.acquire();
		const controller = new AbortController();
		const aborted = gate.acquire(controller.signal);
		const third = gate.acquire();
		controller.abort();
		await expect(aborted).rejects.toThrow("cancelled");
		first();
		const release = await third;
		release();
	});

	it("releases a synchronous startup failure and skips a wait cancelled on grant", async () => {
		const gate = new StartGate(1);
		await expect(
			withStartSlot(
				undefined,
				() => {
					throw new Error("startup");
				},
				gate,
			),
		).rejects.toThrow("startup");
		const release = gate.tryAcquire()!;
		const stop = new AbortController();
		const start = vi.fn(async () => {});
		const queued = withStartSlot(stop.signal, start, gate);
		release();
		stop.abort();
		await expect(queued).rejects.toThrow("cancelled");
		expect(start).not.toHaveBeenCalled();
		expect(gate.tryAcquire()).toBeTypeOf("function");
	});

	it("limits to two by default", () => expect(MAX_STARTING_CHILDREN).toBe(2));
});

describe("superviseChild start gate", () => {
	afterEach(() => {
		for (const child of children) child.stdout.destroy();
		children.length = 0;
	});

	const run = (signal?: AbortSignal) =>
		superviseChild(
			{
				task: "t",
				args: [],
				cwd: process.cwd(),
				identity: { id: `id-${Math.random()}` },
				signal,
				onProgress: () => undefined,
			},
			{
				command: "node",
				prefix: [],
				history: { limit: 0, requests: 0 },
				nonce: "",
				nonceFile: undefined,
				rolePromptFile: undefined,
				resources: {},
			},
		).catch(() => undefined);

	it("never has more than two children starting; a failed child frees its slot", async () => {
		for (let i = 0; i < 6; i++) void run();
		await tick();
		expect(children).toHaveLength(2);
		children[0].ready();
		await tick();
		expect(children).toHaveLength(3);
		children[1].exit(1);
		await tick();
		expect(children).toHaveLength(4);
		children[2].ready();
		children[3].ready();
		await tick();
		expect(children).toHaveLength(6);
		for (const child of children) child.exit(1);
	});

	it("an aborted run waiting for the gate never spawns", async () => {
		for (let i = 0; i < 2; i++) void run();
		const controller = new AbortController();
		const waiting = run(controller.signal);
		await tick();
		controller.abort();
		await waiting;
		expect(children).toHaveLength(2);
		for (const child of children) child.exit(1);
		await tick();
		expect(children).toHaveLength(2);
	});
});
