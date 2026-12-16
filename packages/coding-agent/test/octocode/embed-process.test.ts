import { fork, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EmbedProcess, MAX_CRASHES, type EmbedChild } from "../../src/octocode/history/vectors/embed-process.ts";

/** A fake embedding child that answers like the real one and aborts like onnxruntime on the text "abort". */
const CHILD = `
process.on("disconnect", () => process.exit(0));
process.on("message", (m) => {
	const { texts } = m.embed;
	if (texts.includes("abort")) process.kill(process.pid, "SIGABRT");
	if (texts.includes("hang")) return;
	if (texts.includes("slow")) {
		setTimeout(() => {
			process.send({ id: m.id, ok: true, vectors: texts.map(() => new Float32Array([1, 0])) });
		}, 120);
		return;
	}
	process.send({ id: m.id, ok: true, vectors: texts.map(() => new Float32Array([1, 0])) });
});
`;

describe("the embedding process", () => {
	let dir: string;
	let script: string;
	let clock: number;
	let records: string[];
	let spawned: EmbedChild[];
	let made: EmbedProcess[];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "embed-process-"));
		script = join(dir, "child.mjs");
		writeFileSync(script, CHILD);
		clock = 1_000_000;
		records = [];
		spawned = [];
		made = [];
	});
	afterEach(() => {
		for (const embed of made) embed.stop();
		for (const child of spawned) child.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	});

	const create = (over: { idleMs?: number; timeoutMs?: number } = {}) => {
		const embed = new EmbedProcess({
			spawn: () => {
				const child = fork(script, [], { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
				spawned.push(child);
				return child;
			},
			now: () => clock,
			record: (message) => records.push(message),
			...over,
		});
		made.push(embed);
		return embed;
	};
	const run = (embed: EmbedProcess, ...texts: string[]) => embed.embed("m", dir, texts, "passage");

	it("embeds through the child", async () => {
		const embed = create();
		const [vector] = await run(embed, "hello");
		expect([...(vector ?? [])]).toEqual([1, 0]);
		expect(records).toEqual([]);
	});

	it("survives the child aborting mid-request: the request fails, one record is logged, the next request works after the backoff", async () => {
		const embed = create();
		await run(embed, "warm");
		await expect(run(embed, "abort")).rejects.toThrow(/signal SIGABRT/);
		expect(records).toHaveLength(1);
		expect(records[0]).toContain("SIGABRT");
		// During the backoff a request fails at once (recall uses words) and nothing more is logged.
		await expect(run(embed, "soon")).rejects.toThrow(/restarting/);
		expect(records).toHaveLength(1);
		clock += 1_001;
		expect((await run(embed, "again")).length).toBe(1);
	});

	it("gives up for the session after repeated crashes", async () => {
		const embed = create();
		for (let crash = 1; crash <= MAX_CRASHES; crash++) {
			clock += 120_000;
			await expect(run(embed, "abort")).rejects.toThrow();
		}
		expect(embed.disabled).toBe(true);
		clock += 120_000;
		await expect(run(embed, "ok")).rejects.toThrow(/off for this session/);
		expect(records).toHaveLength(MAX_CRASHES);
		expect(records.at(-1)).toContain("off for this session");
		expect(spawned).toHaveLength(MAX_CRASHES);
	});

	it("fails every request a crash held, not just the one that aborted", async () => {
		const embed = create();
		const held = [run(embed, "abort"), run(embed, "hello"), run(embed, "hello")];
		const results = await Promise.allSettled(held);
		expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
		expect(records).toHaveLength(1);
		expect(records[0]).toContain("3 request(s) failed");
	});

	it("kills a hung child at the request timeout, fails what it held, and restarts it under the backoff", async () => {
		const embed = create({ timeoutMs: 250 });
		await run(embed, "warm");
		const hung = spawned[0];
		const exited = new Promise((resolve) => hung?.on("exit", resolve));
		const held = [run(embed, "hang"), run(embed, "hang")];
		const results = await Promise.allSettled(held);
		expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(String((results[0] as PromiseRejectedResult).reason)).toMatch(/did not answer within 250 ms/);
		await exited;
		expect((hung as unknown as { killed: boolean }).killed).toBe(true);
		expect(records).toHaveLength(1);
		// Inside the backoff the embed fails at once; after it a new child answers.
		await expect(run(embed, "soon")).rejects.toThrow(/restarting/);
		clock += 1_001;
		expect((await run(embed, "again")).length).toBe(1);
		expect(spawned).toHaveLength(2);
	});

	it("does not time out a request that is answered", async () => {
		const embed = create({ timeoutMs: 5_000 });
		await run(embed, "one");
		await run(embed, "two");
		expect(records).toEqual([]);
		expect(spawned).toHaveLength(1);
	});

	it("bounds its queue", async () => {
		const embed = create();
		const held = Array.from({ length: 32 }, () => run(embed, "hang").catch((error: Error) => error));
		await expect(run(embed, "one more")).rejects.toThrow(/queue is full/);
		embed.stop();
		await Promise.all(held);
	});

	it("kills the child on stop and takes no more requests", async () => {
		const embed = create();
		await run(embed, "warm");
		const child = spawned[0];
		const exited = new Promise((resolve) => child.on("exit", resolve));
		embed.stop();
		await exited;
		expect((child as unknown as { killed: boolean }).killed).toBe(true);
		await expect(run(embed, "late")).rejects.toThrow(/stopped/);
		expect(records).toEqual([]); // a planned stop is not a crash
	});

	it("ends an idle child without counting a crash", async () => {
		const embed = create({ idleMs: 20 });
		await run(embed, "warm");
		const child = spawned[0];
		await new Promise((resolve) => child.on("exit", resolve));
		expect(embed.disabled).toBe(false);
		expect(records).toEqual([]);
		expect((await run(embed, "again")).length).toBe(1);
		expect(spawned).toHaveLength(2);
	});

	it("a spawn failure rejects the request instead of throwing", async () => {
		const embed = new EmbedProcess({
			spawn: () => {
				throw new Error("no fork");
			},
		});
		made.push(embed);
		await expect(run(embed, "x")).rejects.toThrow(/could not start: no fork/);
	});

	it("queues concurrent requests so each timeout starts when the child begins that request, not while queued", async () => {
		const embed = create({ timeoutMs: 250 });
		await run(embed, "warm");
		const results = await Promise.all([run(embed, "slow"), run(embed, "slow"), run(embed, "slow")]);
		expect(results.map((vectors) => vectors.length)).toEqual([1, 1, 1]);
		expect(records).toEqual([]);
		expect(spawned).toHaveLength(1);
	});

	it("resets the consecutive crash counter after a successful embed", async () => {
		const embed = create();
		for (let crash = 1; crash < MAX_CRASHES; crash++) {
			clock += 120_000;
			await expect(run(embed, "abort")).rejects.toThrow(/SIGABRT/);
		}
		clock += 120_000;
		expect((await run(embed, "ok")).length).toBe(1);
		for (let crash = 1; crash < MAX_CRASHES; crash++) {
			clock += 120_000;
			await expect(run(embed, "abort")).rejects.toThrow(/SIGABRT/);
		}
		expect(embed.disabled).toBe(false);
		clock += 2_001;
		expect((await run(embed, "recovered")).length).toBe(1);
	});

	it("lets the host process exit immediately while an idle embed child is still warm", async () => {
		const moduleUrl = new URL("../../src/octocode/history/vectors/embed-process.ts", import.meta.url).href;
		const code = `
			import { fork } from "node:child_process";
			import { EmbedProcess } from ${JSON.stringify(moduleUrl)};
			const embed = new EmbedProcess({
				idleMs: 60_000,
				spawn: () =>
					fork(${JSON.stringify(script)}, [], {
						execArgv: [],
						serialization: "advanced",
						stdio: ["ignore", "ignore", "ignore", "ipc"],
					}),
			});
			const vectors = await embed.embed("m", ${JSON.stringify(dir)}, ["hello"], "passage");
			if (vectors.length !== 1) process.exit(2);
		`;
		const host = spawn(process.execPath, ["--input-type=module", "-e", code], {
			cwd: fileURLToPath(new URL("../..", import.meta.url)),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		host.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const outcome = await new Promise<{ exited: boolean; code: number | null }>((resolve) => {
			const timer = setTimeout(() => {
				host.kill("SIGKILL");
				resolve({ exited: false, code: null });
			}, 1_500);
			host.on("exit", (exitCode) => {
				clearTimeout(timer);
				resolve({ exited: true, code: exitCode });
			});
		});
		expect(stderr).toBe("");
		expect(outcome).toEqual({ exited: true, code: 0 });
	});
});
