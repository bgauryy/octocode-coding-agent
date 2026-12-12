import * as registry from "../../src/octocode/api/registry.ts";
import { ApiServer } from "../../src/octocode/api/server.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../src/octocode/api/client.ts";
import { registerApi } from "../../src/octocode/api/register.ts";
import {
	apiDir,
	type InstanceRecord,
	instancesDir,
	listInstances,
	removeSocket,
	socketPath,
	writeRecord,
} from "../../src/octocode/api/registry.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(stops.splice(0).map((stop) => stop()));
	vi.unstubAllEnvs();
});

function setup(env: Record<string, string> = {}) {
	vi.stubEnv("OCTOCODE_HOME", tmp("octo-api-reg-"));
	const dir = apiDir();
	fs.mkdirSync(dir, { recursive: true });
	vi.stubEnv("OCTOCODE_API_HTTP", "");
	for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	const { api } = fakeHost();
	const commands = new Subcommands();
	const wired = registerApi(
		api,
		commands,
		{ list: () => [], tell: () => ({ sent: [] }), deliverable: (text) => text },
		() => "1.2.3",
	);
	stops.push(wired.stop);
	const ctx = fakeCtx({ cwd: tmp() });
	const run = (args: string) => commands.get("api")!.handler(args, ctx);
	return { dir, wired, commands, ctx, run, notes: ctx.ui.notes };
}

const deadPid = (): number => spawnSync(process.execPath, ["-e", "0"]).pid;

describe("/api", () => {
	it("rejects malformed or trailing arguments before starting or stopping a server", async () => {
		const { run, notes, wired, dir } = setup();
		const start = vi.spyOn(wired.api, "start");
		const stop = vi.spyOn(wired.api, "stop");
		try {
			for (const args of ["on httpp", "on http extra", "off http", "off extra", "sideways"]) {
				await run(args);
				expect(notes.at(-1)).toEqual({ type: "warning", message: "Usage: /api [on [http] | off]" });
			}
			expect(start).not.toHaveBeenCalled();
			expect(stop).not.toHaveBeenCalled();
			expect(listInstances(dir)).toEqual([]);
		} finally {
			start.mockRestore();
			stop.mockRestore();
		}
	});

	it("reports command status and failures on stderr in headless mode", async () => {
		const { commands, wired } = setup();
		const ctx = fakeCtx({ cwd: tmp(), hasUI: false });
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const start = vi.spyOn(wired.api, "start").mockRejectedValueOnce(new Error("Cannot start fixture"));
		try {
			await commands.get("api")!.handler("", ctx);
			expect(stderr).toHaveBeenLastCalledWith(expect.stringContaining("Octocode API is off."));
			await commands.get("api")!.handler("on", ctx);
			expect(stderr).toHaveBeenLastCalledWith("Cannot start fixture\n");
		} finally {
			stderr.mockRestore();
			start.mockRestore();
		}
	});

	it("reports off, starts on the socket, adds HTTP, stops again, and rejects unknown actions", async () => {
		const { run, notes, wired, dir } = setup();
		await run("");
		expect(notes.at(-1)).toMatchObject({ type: "info", message: expect.stringContaining("Octocode API is off") });

		await run("on");
		const info = wired.api.instance!;
		expect(notes.at(-1)!.message).toContain(`Octocode API ${info.id}`);
		expect(notes.at(-1)!.message).toContain(`Discovery: ${dir}/instances/${info.id}.json`);
		if (process.platform !== "win32") expect(await new ApiClient(info).call("ping")).toEqual({});

		await run("on http");
		const withHttp = wired.api.instance!;
		expect(withHttp.http?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(notes.at(-1)!.message).toContain("(token in the instance file)");
		expect(listInstances(dir).map((record) => record.id)).toEqual([withHttp.id]);

		await run("off");
		expect(wired.api.instance).toBeUndefined();
		expect(listInstances(dir)).toEqual([]);
		expect(notes.at(-1)!.message).toContain("Octocode API is off");
		// `off` rebinds the session, so `on` works again.
		await run("on");
		expect(wired.api.running).toBe(true);

		await run("sideways");
		expect(notes.at(-1)).toEqual({ type: "warning", message: "Usage: /api [on [http] | off]" });
		expect(setup().commands.get("api")!.complete!("o")?.map((item) => item.value)).toEqual(["on", "on http", "off"]);
	});

	it("reports a start failure as an error instead of throwing", async () => {
		const { run, notes, dir } = setup();
		// A file where the instances directory must go makes the start fail.
		fs.writeFileSync(instancesDir(dir), "not a directory");
		await run("on");
		expect(notes.at(-1)!.type).toBe("error");
		expect(notes.at(-1)!.message).toMatch(/EEXIST|ENOTDIR|not a directory/i);
	});

	it("starts from the environment at session start and reports a failure: a warning with a UI, stderr without one", async () => {
		const { wired, ctx, dir } = setup({ OCTOCODE_API_HTTP: "0" });
		await wired.start(ctx);
		expect(wired.api.instance?.http?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
		await wired.stop();
		fs.rmSync(dir, { recursive: true, force: true });
		fs.writeFileSync(dir, "blocked");
		await wired.start(ctx);
		expect(ctx.ui.notes.at(-1)).toMatchObject({
			type: "warning",
			message: expect.stringMatching(/EEXIST|ENOTDIR|not a directory/i),
		});
		const headless = fakeCtx({ cwd: tmp(), hasUI: false });
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await wired.start(headless);
			expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/(EEXIST|ENOTDIR|not a directory).*\n$/i));
		} finally {
			stderr.mockRestore();
		}
		expect(headless.ui.notes).toEqual([]);
	});

	it("says why a bad OCTOCODE_API_HTTP keeps the API off, and still binds for /api on", async () => {
		const { wired, ctx, run, notes } = setup({ OCTOCODE_API_HTTP: "abc" });
		await wired.start(ctx);
		expect(wired.api.instance).toBeUndefined();
		expect(notes.at(-1)).toMatchObject({
			type: "warning",
			message: expect.stringContaining("OCTOCODE_API_HTTP=abc is not a port"),
		});
		await run("on");
		const bound = wired.api.instance;
		if (process.platform === "win32") expect(bound?.http?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
		else expect(bound?.socket).toMatch(/\.sock$/);
	});

	it("stays off after /api off, across a session switch, until /api on", async () => {
		const { wired, ctx, run } = setup();
		await wired.start(ctx);
		if (process.platform === "win32") return;
		expect(wired.api.instance?.socket).toMatch(/\.sock$/);
		await run("off");
		expect(wired.api.instance).toBeUndefined();
		await wired.start(ctx);
		expect(wired.api.instance).toBeUndefined();
		await run("on");
		expect(wired.api.instance).toBeDefined();
	});
});

describe("instance registry", () => {
	const record = (id: string, extra: Partial<InstanceRecord> = {}): InstanceRecord => ({
		id,
		pid: process.pid,
		cwd: "/w",
		startedAt: 1,
		protocol: 1,
		...extra,
	});

	it("lives in the Octocode home, with no separate override", () => {
		expect(apiDir({ OCTOCODE_HOME: "/h", OCTOCODE_API_DIR: "/elsewhere" })).toBe(path.join("/h", "api"));
	});

	it("lists live records oldest first, skips corrupt or partial ones and sweeps dead ones with their sockets", () => {
		const dir = tmp("octo-reg-");
		expect(listInstances(path.join(dir, "missing"))).toEqual([]);
		writeRecord(dir, record("pi-b", { startedAt: 20 }));
		writeRecord(dir, record("pi-a", { startedAt: 10 }));
		const socket = path.join(dir, "dead.sock");
		fs.writeFileSync(socket, "");
		writeRecord(dir, record("pi-dead", { pid: deadPid(), socket }));
		fs.writeFileSync(path.join(instancesDir(dir), "corrupt.json"), "{");
		fs.writeFileSync(path.join(instancesDir(dir), "partial.json"), JSON.stringify({ id: 7 }));
		fs.writeFileSync(path.join(instancesDir(dir), "notes.txt"), "ignored");
		expect(listInstances(dir).map((entry) => entry.id)).toEqual(["pi-a", "pi-b"]);
		expect(fs.existsSync(path.join(instancesDir(dir), "pi-dead.json"))).toBe(false);
		expect(fs.existsSync(socket)).toBe(false);
		// Corrupt files are left for their writer, not deleted.
		expect(fs.existsSync(path.join(instancesDir(dir), "corrupt.json"))).toBe(true);
		if (process.platform !== "win32") expect(fs.statSync(instancesDir(dir)).mode & 0o777).toBe(0o700);
	});

	it("keeps a socket next to its record when the path fits and moves a long one to the temp directory", () => {
		expect(socketPath("/short", "pi-1")).toBe(path.join("/short", "pi-1.sock"));
		const long = socketPath(`/${"x".repeat(120)}`, "pi-2");
		expect(path.basename(long)).toBe("pi-2.sock");
		expect(Buffer.byteLength(long)).toBeLessThan(110);
		removeSocket(long);
	});
});

describe("API listener lifecycle", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function listener() {
		const { wired, ctx, dir } = setup();
		const listen = vi.spyOn(ApiServer.prototype, "listenHttp").mockImplementation(async function (this: ApiServer) {
			this.httpUrl = "http://127.0.0.1:4321";
		});
		const close = vi.spyOn(ApiServer.prototype, "close");
		const start = () => wired.api.start(ctx, { socket: false, http: 0 });
		return { ...wired, start, listen, close, records: () => listInstances(dir, false) };
	}

	it("releases a denied listener and permits a retry", async () => {
		const { start, api, listen, close, records } = listener();
		listen.mockRejectedValueOnce(new Error("listen EPERM"));
		await expect(start()).rejects.toThrow("listen EPERM");
		expect(api.running).toBe(false);
		expect(records()).toEqual([]);
		expect(close).toHaveBeenCalledTimes(1);
		await start();
		expect(records()).toEqual([api.instance]);
	});

	it("rolls back a listener when discovery fails", async () => {
		const { start, api, close, records } = listener();
		vi.spyOn(registry, "writeRecord").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		await expect(start()).rejects.toThrow("disk full");
		expect(api.running).toBe(false);
		expect(api.instance).toBeUndefined();
		expect(close).toHaveBeenCalledTimes(1);
		await start();
		expect(records()).toEqual([api.instance]);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("closes a listener that finishes binding during shutdown", async () => {
		const { start, stop, listen, api, close, records } = listener();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		listen.mockImplementationOnce(() => {
			entered.resolve();
			return release.promise;
		});
		const publish = vi.spyOn(registry, "writeRecord");
		const pending = start();
		await entered.promise;
		const stopped = stop();
		release.resolve();
		await Promise.all([pending, stopped]);
		expect(publish).not.toHaveBeenCalled();
		expect(api.running).toBe(false);
		expect(close).toHaveBeenCalledTimes(1);
		expect(records()).toEqual([]);
	});

	it("closes the listener even when the registry file cannot be removed", async () => {
		const { start, stop, api, close } = listener();
		await start();
		const id = api.instance!.id;
		vi.spyOn(registry, "removeRecord").mockImplementationOnce(() => {
			throw new Error("unlink denied");
		});
		try {
			await expect(stop()).rejects.toThrow("unlink denied");
			expect(api.running).toBe(false);
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			registry.removeRecord(api.directory, id);
		}
	});

	it("leaves only the last replacement discoverable", async () => {
		const { start, stop, api, records } = listener();
		await Promise.all([start(), start(), start()]);
		expect(records()).toEqual([api.instance]);
		await stop();
		expect(records()).toEqual([]);
	});
});
