import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { CodemodeExecutors, executorEnv, quickjsWasmPath } from "../../src/octocode/native/tools/codemode/pool.ts";
import { executorMessage, hostMessage } from "../../src/octocode/native/tools/codemode/protocol.ts";
import { workspaceFiles } from "../../src/octocode/native/tools/codemode/reader.ts";
import { capWasmMemory } from "../../src/octocode/native/tools/codemode/wasm-memory-cap.ts";
import * as sandbox from "../../src/octocode/native/tools/codemode/executor-sandbox.ts";
import { tmp } from "./helpers.ts";

/** Where the sandbox runs for real: macOS, or Linux with bubblewrap installed; other hosts skip those tests. */
const sandboxHost = sandbox.executorSandboxAvailable();
const wasm = quickjsWasmPath();

const saved = { HOME: process.env.HOME, agentDir: process.env[ENV_AGENT_DIR] };
let home = "";
let workspace = "";
beforeEach(() => {
	home = fs.realpathSync(tmp());
	workspace = fs.realpathSync(tmp());
	process.env.HOME = home;
	process.env[ENV_AGENT_DIR] = fs.realpathSync(tmp());
	fs.mkdirSync(path.join(home, ".ssh"));
	fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "fake-ssh-key");
	fs.writeFileSync(path.join(home, "notes.txt"), "home-canary");
	fs.writeFileSync(path.join(workspace, "data.json"), JSON.stringify({ items: [3, 4, 5] }));
});
afterEach(() => {
	if (saved.HOME === undefined) delete process.env.HOME;
	else process.env.HOME = saved.HOME;
	if (saved.agentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = saved.agentDir;
});

describe("executor startup failure", () => {
	it.each(["sandbox", "spawn"])("wakes queued jobs when %s fails before ready", async (kind) => {
		const launch = vi.spyOn(sandbox, "executorLaunch");
		if (kind === "sandbox")
			launch.mockImplementation(() => {
				throw new Error("sandbox unavailable");
			});
		else launch.mockReturnValue({ file: path.join(workspace, "missing-executable"), args: [] });
		const pool = new CodemodeExecutors(workspace, path.join(workspace, "unused.wasm"));
		try {
			const results = await Promise.allSettled(
				Array.from({ length: 8 }, () =>
					pool.run({ code: "", tools: [], timeoutMs: 1000 }, async () => ({ ok: true, value: null })),
				),
			);
			expect(results.every((result) => result.status === "rejected")).toBe(true);
			expect(launch).toHaveBeenCalledTimes(8);
			await vi.waitFor(() => expect(pool.size()).toBe(0));
		} finally {
			pool.close();
			launch.mockRestore();
		}
	});
});

it("recovers from a nested tool's non-JSON answer and observes a warm executor's exit", async () => {
	const protocol = `
		const send = m => console.log(JSON.stringify(m));
		require("node:readline").createInterface({input:process.stdin}).on("line", line => {
			const msg = JSON.parse(line);
			if (msg.code === "stop") process.exit(1);
			if (msg.type === "run") send({type:"call",call:0,name:"test",args:{}});
			else send({type:"done",ok:msg.ok,error:msg.error,output:[],truncated:false,calls:1,ms:1});
		});
		send({type:"ready"});
	`;
	const launch = vi
		.spyOn(sandbox, "executorLaunch")
		.mockReturnValue({ file: process.execPath, args: ["-e", protocol] });
	const pool = new CodemodeExecutors(workspace, path.join(workspace, "unused.wasm"));
	const run = (code: string) =>
		pool.run({ code, tools: ["test"], timeoutMs: 5000 }, async () => ({ ok: true, value: 1n }));
	try {
		await expect(run("call")).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/bigint/i) });
		await expect(run("stop")).rejects.toThrow("executor stopped");
		expect(launch).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(pool.size()).toBe(0));
	} finally {
		pool.close();
		launch.mockRestore();
	}
});

describe("the codemode memory ceiling", () => {
	it("adds a maximum to a memory that has none, so V8 refuses growth past it", () => {
		const capped = capWasmMemory(fs.readFileSync(wasm!), 512);
		const memory = WebAssembly.Module.exports(new WebAssembly.Module(capped as BufferSource)).find(
			(entry) => entry.kind === "memory",
		);
		expect(memory).toBeDefined();
		// A module that grows one page at a time stops at the ceiling.
		const grow = Uint8Array.from([
			0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 5, 3, 1, 0, 1, 7, 8, 1, 4, 103, 114, 111, 119, 0,
			0, 10, 8, 1, 6, 0, 65, 1, 64, 0, 11,
		]);
		const instance = new WebAssembly.Instance(new WebAssembly.Module(capWasmMemory(grow, 3) as BufferSource));
		const step = instance.exports.grow as () => number;
		expect([step(), step(), step()]).toEqual([1, 2, -1]);
	});

	it("refuses a module whose initial memory is above the ceiling", () => {
		expect(() => capWasmMemory(fs.readFileSync(wasm!), 1)).toThrow();
	});
});

describe("the codemode protocol", () => {
	it("accepts only well-formed lines", () => {
		expect(executorMessage('{"type":"ready"}')).toEqual({ type: "ready" });
		expect(executorMessage('{"type":"call","call":0,"name":"bash","args":{}}')?.type).toBe("call");
		expect(executorMessage('{"type":"call","call":-1,"name":"bash"}')).toBeUndefined();
		expect(
			executorMessage('{"type":"done","ok":true,"output":[1],"truncated":false,"calls":0,"ms":1}'),
		).toBeUndefined();
		expect(executorMessage("not json")).toBeUndefined();
		expect(hostMessage('{"type":"run","code":"1","tools":[],"timeoutMs":0}')).toBeUndefined();
		expect(hostMessage('{"type":"result","call":2,"ok":false,"error":"no"}')).toEqual({
			type: "result",
			call: 2,
			ok: false,
			error: "no",
		});
	});
});

describe("codemode's workspace reads", () => {
	it("read files inside the workspace and refuse everything else", () => {
		fs.symlinkSync(path.join(home, "notes.txt"), path.join(workspace, "escape.txt"));
		const files = workspaceFiles(workspace, () => "none");
		expect(JSON.parse(files.read({ path: "data.json" }))).toEqual({ items: [3, 4, 5] });
		expect(files.list({}).map((entry) => entry.name)).toEqual(["data.json", "escape.txt"]);
		expect(files.exists({ path: "missing.json" })).toBe(false);
		expect(() => files.read({ path: path.join(home, "notes.txt") })).toThrow();
		expect(() => files.read({ path: "../x" })).toThrow();
		expect(() => files.read({ path: "escape.txt" })).toThrow();
		expect(() => files.exists({ path: path.join(home, "notes.txt") })).toThrow();
	});

	it("follow the session's read rules: a deny or an ask refuses", () => {
		expect(() => workspaceFiles(workspace, () => "deny").read({ path: "data.json" })).toThrow();
		expect(() => workspaceFiles(workspace, () => "ask").read({ path: "data.json" })).toThrow();
	});
});

describe("the codemode executor's environment", () => {
	it("holds PATH and the module path, nothing else of the host's", () => {
		process.env.OPENAI_API_KEY = "sk-planted";
		try {
			const env = executorEnv("/x/quickjs.wasm");
			expect(Object.keys(env).sort()).toEqual(["NODE_DISABLE_COMPILE_CACHE", "OCTOCODE_CODEMODE_WASM", "PATH"]);
		} finally {
			delete process.env.OPENAI_API_KEY;
		}
	});
});

const run = promisify(execFile);

describe.skipIf(!sandboxHost)("the codemode executor's sandbox", () => {
	/** Runs `code` in Node as the executor runs, with `readable` open; `attempt(name, action)` prints whether it worked. */
	const probe = async (code: string, readable = [path.dirname(wasm!)]): Promise<string[]> => {
		const script = `const fs = require("node:fs");
			const attempt = (name, action) => { try { action(); console.log(name + "=done"); } catch { console.log(name + "=refused"); } };
			${code}`;
		const launch = sandbox.executorLaunch([process.execPath, "-e", script], workspace, readable);
		const { stdout } = await run(launch.file, launch.args, { cwd: "/", env: { PATH: process.env.PATH } });
		return stdout.trim().split("\n");
	};
	const read = (name: string, file: string) => `attempt("${name}", () => fs.readFileSync(${JSON.stringify(file)}));`;
	const write = (name: string, file: string) =>
		`attempt("${name}", () => fs.writeFileSync(${JSON.stringify(file)}, "x"));`;

	it("reads its own files, and closes the home folder, the workspace and every write", async () => {
		expect(
			await probe(
				[
					read("own", wasm!),
					read("ssh", path.join(home, ".ssh", "id_ed25519")),
					read("home", path.join(home, "notes.txt")),
					read("workspace", path.join(workspace, "data.json")),
					write("write", path.join(workspace, "w")),
					write("tmp", "/tmp/octocode-codemode-probe"),
				].join("\n"),
			),
		).toEqual(["own=done", "ssh=refused", "home=refused", "workspace=refused", "write=refused", "tmp=refused"]);
		expect(fs.existsSync(path.join(workspace, "w"))).toBe(false);
	});

	it("opens a readable folder inside the home folder, never a credential path inside that", async () => {
		expect(
			await probe(
				[
					read("home", path.join(home, "notes.txt")),
					read("ssh", path.join(home, ".ssh", "id_ed25519")),
					write("write", path.join(home, "w")),
				].join("\n"),
				[home],
			),
		).toEqual(["home=done", "ssh=refused", "write=refused"]);
	});

	it("starts no other program and reaches no server, not even on this machine", async () => {
		let reached = 0;
		const server = http.createServer((_request, response) => {
			reached++;
			response.end("ok");
		});
		await once(server.listen(0, "127.0.0.1"), "listening");
		const { port } = server.address() as AddressInfo;
		try {
			expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
			const out = await probe(`
				if (process.platform === "darwin")
					attempt("spawn", () => { const { error } = require("node:child_process").spawnSync("/bin/echo"); if (error) throw error; });
				fetch("http://127.0.0.1:${port}/").then(() => console.log("connect=done"), () => console.log("connect=refused"));`);
			expect(out).toEqual([...(process.platform === "darwin" ? ["spawn=refused"] : []), "connect=refused"]);
			expect(reached).toBe(1);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});
});

describe.skipIf(!sandboxHost)("codemode scripts in the sandboxed executor", () => {
	let executors: CodemodeExecutors | undefined;
	afterAll(() => executors?.close());
	const tools = ["search"];
	const answer = async (name: string, args: unknown) => {
		if (name === "fs.read") return { ok: true as const, value: workspaceFiles(workspace, () => "none").read(args) };
		if (name === "search") return { ok: true as const, value: { hits: [(args as { q: string }).q] } };
		return { ok: false as const, error: `no callable tool is named ${name}` };
	};

	it("names the likely tool and the callable list when a script calls an unknown one", async () => {
		executors ??= new CodemodeExecutors(workspace, wasm!);
		const out = await executors.run(
			{ code: "await tools.Search({ q: 'x' })", tools: ["mcp__x__search"], timeoutMs: 10_000 },
			answer,
		);
		expect(out).toMatchObject({ ok: false });
		expect(JSON.stringify(out)).toContain("did you mean tools.mcp__x__search");
	});

	it("unwraps MCP results with json() and follows cursors with paged()", async () => {
		executors ??= new CodemodeExecutors(workspace, wasm!);
		const pages: Record<string, unknown> = {
			first: { n: 1, next: { tool: "page", input: { cursor: "c2" } } },
			c2: { n: 2 },
		};
		const out = await executors.run(
			{
				code: "const p = await paged('page', { q: 1 }); return [p.length, p.map((x) => x.n), json('plain text')]",
				tools: ["page"],
				timeoutMs: 10_000,
			},
			async (_name, args) => ({
				ok: true as const,
				value: {
					content: [{ type: "text", text: JSON.stringify(pages[(args as { cursor?: string }).cursor ?? "first"]) }],
				},
			}),
		);
		expect(out).toMatchObject({ ok: true, value: [2, [1, 2], "plain text"] });
	});

	it("runs scripts that read files and call tools, warm after the first", async () => {
		executors = new CodemodeExecutors(workspace, wasm!);
		const first = await executors.run(
			{
				code: "const d = await fs.readJson('data.json'); const r = await tools.search({ q: 'x' }); print(d.items.length); return [d.items.reduce((a, b) => a + b, 0), r.hits[0]];",
				tools,
				timeoutMs: 10_000,
			},
			answer,
		);
		expect(first).toMatchObject({ ok: true, value: [12, "x"], output: ["3"], calls: 2 });
		const second = await executors.run({ code: "return 1 + 1", tools, timeoutMs: 10_000 }, answer);
		expect(second).toMatchObject({ ok: true, value: 2, startMs: 0 });
	});

	it("ends a runaway loop at its deadline and a memory bomb at the limit, through the engine", async () => {
		executors ??= new CodemodeExecutors(workspace, wasm!);
		const loop = await executors.run({ code: "while (true) {}", tools, timeoutMs: 500 }, answer);
		expect(loop.ok).toBe(false);
		expect(loop.ms).toBeLessThan(1_500);
		const bomb = await executors.run(
			{ code: "const a = []; while (true) a.push('x'.repeat(1 << 20) + a.length);", tools, timeoutMs: 10_000 },
			answer,
		);
		expect(bomb.ok).toBe(false);
		expect(bomb.ms).toBeLessThan(10_000);
		const caught = await executors.run(
			{ code: "try { while (true) {} } catch { return 'caught' }", tools, timeoutMs: 300 },
			answer,
		);
		// A `catch` cannot keep a script alive past its deadline.
		expect(caught.ok).toBe(false);
		expect(caught.ms).toBeLessThan(1_500);
	});

	it("never runs a script cancelled while its executor is still starting", async () => {
		const cold = new CodemodeExecutors(workspace, wasm!);
		const calls: string[] = [];
		const controller = new AbortController();
		const pending = cold.run(
			{ code: "await tools.search({ q: 'side effect' });", tools, timeoutMs: 10_000 },
			async (name, args) => {
				calls.push(name);
				return answer(name, args);
			},
			controller.signal,
		);
		setTimeout(() => controller.abort(), 20);
		await expect(pending).rejects.toThrow();
		// A barrier instead of a wait: one script runs at a time per executor, so a cancelled script that had been sent
		// would have made its call before this one finishes.
		await expect(cold.run({ code: "return 1", tools, timeoutMs: 10_000 }, answer)).resolves.toMatchObject({ ok: true });
		cold.close();
		expect(calls).toEqual([]);
	});

	it("runs at most two executor processes for many scripts at once", async () => {
		const busy = new CodemodeExecutors(workspace, wasm!);
		const gate = Promise.withResolvers<void>();
		const occupied = Promise.withResolvers<void>();
		let started = 0;
		const held = async (name: string, args: unknown) => {
			if (name === "search") {
				if (++started === 2) occupied.resolve();
				await gate.promise;
			}
			return answer(name, args);
		};
		const runs = Array.from({ length: 5 }, () =>
			busy.run({ code: "return (await tools.search({ q: 'x' })).hits[0];", tools, timeoutMs: 20_000 }, held),
		);
		try {
			// Observe every rejection immediately, including a failure before either worker is ready.
			await Promise.race([occupied.promise, ...runs]);
			expect(started).toBe(2);
			expect(busy.size()).toBe(2);
			gate.resolve();
			const results = await Promise.all(runs);
			expect(results.every((result) => result.ok)).toBe(true);
			expect(busy.size()).toBeLessThanOrEqual(2);
		} finally {
			gate.resolve();
			busy.close();
			await Promise.allSettled(runs);
		}
	});

	it("retires an executor that stays idle", async () => {
		const brief = new CodemodeExecutors(workspace, wasm!, { idleMs: 200 });
		await brief.run({ code: "return 1", tools, timeoutMs: 10_000 }, answer);
		expect(brief.size()).toBe(1);
		await vi.waitFor(() => expect(brief.size()).toBe(0), { timeout: 30_000, interval: 50 });
		brief.close();
	});

	it("gives a script no host globals and no way around its frozen bindings", async () => {
		executors ??= new CodemodeExecutors(workspace, wasm!);
		const globals = await executors.run(
			{
				code: "return [typeof require, typeof process, typeof fetch, typeof setTimeout, typeof WebAssembly, typeof __call, typeof __emit, Object.isFrozen(tools), Object.isFrozen(fs)]",
				tools,
				timeoutMs: 5_000,
			},
			answer,
		);
		expect(globals.value).toEqual([
			"undefined",
			"undefined",
			"undefined",
			"undefined",
			"undefined",
			"undefined",
			"undefined",
			true,
			true,
		]);
		const outside = await executors.run(
			{ code: `return await fs.read(${JSON.stringify(path.join(home, "notes.txt"))})`, tools, timeoutMs: 5_000 },
			answer,
		);
		expect(outside.ok).toBe(false);
		expect(JSON.stringify(outside)).not.toContain("home-canary");
	});
});
