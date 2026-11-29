import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResearchConfigList } from "@octocodeai/octocode-contracts/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOctocodeCli, type OctocodeCli } from "../../src/octocode/cli/resolve.ts";
import { startDaemonServer, type DaemonServer } from "../../src/octocode/web-daemon/server.ts";
import {
	listResearchConfig,
	writeResearchConfig,
	type ResearchConfigOptions,
} from "../../src/octocode/web-daemon/research-config.ts";
import { isolatedEnv } from "./web-daemon-fixture.ts";

let root: string;
const cleanup: Array<() => Promise<void> | void> = [];
const SECRET = "sk-test-secret-value-123";

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-config-research-"));
	// The CLI reads its home from the environment: a temp home keeps the real ~/.octocode untouched.
	vi.stubEnv("HOME", path.join(root, "user"));
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "octocode-home"));
	fs.mkdirSync(path.join(root, "user"), { recursive: true });
});
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const fn of cleanup.splice(0).reverse()) await fn();
	fs.rmSync(root, { recursive: true, force: true });
});

async function daemon(options: ResearchConfigOptions = {}) {
	const { env } = isolatedEnv();
	const server: DaemonServer = await startDaemonServer({
		env,
		onActivity: () => {},
		config: async () => ({}),
		research: (repo) => listResearchConfig(repo, options),
		writeResearch: (command, repo) => writeResearchConfig(command, repo, options),
		onDrain: () => {},
	});
	cleanup.push(() => server.close());
	const url = `http://127.0.0.1:${server.port}`;
	const call = (token: string, body?: unknown, headers: Record<string, string> = { Origin: url }) =>
		fetch(`${url}/api/admin/config/research`, {
			method: body === undefined ? "GET" : "POST",
			headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	return { server, call, url };
}

/** A stand-in CLI: a script that prints a fixed list (with a credential value it must not leak) and records its calls. */
function fakeCli(script: string): () => OctocodeCli {
	const bin = path.join(root, `fake-${Math.random().toString(36).slice(2)}.mjs`);
	fs.writeFileSync(bin, script);
	return () => ({ bin, version: "0.0.0" });
}
const FAKE_LIST = JSON.stringify({
	settings: [
		{
			setting: "a.token",
			key: "A_TOKEN",
			value: SECRET,
			set: true,
			source: "env",
			path: null,
			default: null,
			workspace: "no",
			credential: true,
		},
		{
			setting: "a.flag",
			key: "A_FLAG",
			value: true,
			set: false,
			source: "default",
			path: null,
			default: true,
			workspace: "no",
			credential: false,
		},
	],
	diagnostics: [{ severity: "warning", code: "x", message: "careful", source_path: "/a/.env" }],
});

describe("research settings through a stand-in CLI", () => {
	it("removes a credential's value even when the CLI prints it", async () => {
		const resolveCli = fakeCli(`process.stdout.write(${JSON.stringify(FAKE_LIST)});`);
		const { server, call } = await daemon({ resolveCli });
		const res = await call(server.token);
		const text = await res.text();
		expect(res.status).toBe(200);
		expect(text).not.toContain(SECRET);
		const list = JSON.parse(text) as ResearchConfigList;
		expect(list.settings.find((row) => row.key === "A_TOKEN")).toMatchObject({
			set: true,
			value: null,
			credential: true,
		});
		expect(list.settings.find((row) => row.key === "A_FLAG")?.value).toBe(true);
		expect(list.diagnostics).toEqual([{ severity: "warning", message: "careful", source_path: "/a/.env" }]);
	});

	it("passes a value on stdin, not in argv, with an argv array", async () => {
		const record = path.join(root, "calls.json");
		const resolveCli = fakeCli(`
import fs from "node:fs";
const argv = process.argv.slice(2);
if (argv[1] === "list") process.stdout.write(${JSON.stringify(FAKE_LIST)});
else fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, stdin: fs.readFileSync(0, "utf8") }));
`);
		const { server, call } = await daemon({ resolveCli });
		const res = await call(server.token, { action: "set", key: "A_TOKEN", value: SECRET });
		expect(res.status).toBe(200);
		expect(await res.text()).not.toContain(SECRET);
		expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual({
			argv: ["config", "set", "A_TOKEN", "--stdin"],
			stdin: SECRET,
		});
	});

	it("kills a CLI that outlives the time limit", async () => {
		const pidFile = path.join(root, "pid");
		const resolveCli = fakeCli(`
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
		const { server, call } = await daemon({ resolveCli, timeoutMs: 400 });
		const res = await call(server.token);
		expect(res.status).toBe(500);
		const pid = Number(fs.readFileSync(pidFile, "utf8"));
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
	});

	it("says so when the CLI is not installed", async () => {
		const { server, call } = await daemon({ resolveCli: () => undefined });
		const read = await call(server.token);
		expect(read.status).toBe(500);
		expect(await read.text()).toContain("not available");
		const write = await call(server.token, { action: "unset", key: "A_FLAG" });
		expect(write.status).toBe(501);
	});
});

/**
 * A stand-in CLI that keeps its settings in a JSON file and records each write's argv and stdin. Like the real one it
 * prints a credential's value in `config list` (the daemon must strip it) and writes `source: "home .env"` for a set key.
 */
function statefulCli() {
	const state = path.join(root, "state.json");
	const calls = path.join(root, "write-calls.json");
	const script = `
import fs from "node:fs";
const state = ${JSON.stringify(state)};
const calls = ${JSON.stringify(calls)};
const read = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback);
const argv = process.argv.slice(2);
const values = read(state, {});
const ROWS = [
	{ setting: "github.apiUrl", key: "GITHUB_API_URL", default: "https://api.github.com", credential: false },
	{ setting: "local.enabled", key: "OCTOCODE_ENABLE_LOCAL", default: false, credential: false },
	{ setting: null, key: "TAVILY_API_KEY", default: "unset", credential: true },
];
if (argv[1] === "list") {
	const settings = ROWS.map((row) => {
		const set = Object.hasOwn(values, row.key);
		return { ...row, value: set ? values[row.key] : row.credential ? null : row.default, set, source: set ? "home .env" : "default", path: set ? "/fake/.env" : null, workspace: "no" };
	});
	process.stdout.write(JSON.stringify({ settings, diagnostics: [] }));
} else {
	const input = argv[3] === "--stdin" ? fs.readFileSync(0, "utf8") : undefined;
	const log = read(calls, []);
	log.push({ argv, stdin: input });
	fs.writeFileSync(calls, JSON.stringify(log));
	if (argv[1] === "set") values[argv[2]] = input;
	else delete values[argv[2]];
	fs.writeFileSync(state, JSON.stringify(values));
}
`;
	return {
		resolveCli: fakeCli(script),
		state,
		calls,
		written: () => (fs.existsSync(calls) ? JSON.parse(fs.readFileSync(calls, "utf8")) : []),
	};
}

describe("research settings: set, unset and validation", () => {
	it("lists every setting with its source, and sets and unsets a plain value", async () => {
		const cli = statefulCli();
		const { server, call } = await daemon({ resolveCli: cli.resolveCli });
		const first = (await (await call(server.token)).json()) as ResearchConfigList;
		expect(first.settings).toHaveLength(3);
		expect(first.settings.find((row) => row.key === "GITHUB_API_URL")).toMatchObject({
			set: false,
			source: "default",
			path: null,
			credential: false,
		});

		const set = await call(server.token, {
			action: "set",
			key: "GITHUB_API_URL",
			value: "https://ghe.example.test/api",
		});
		expect(set.status).toBe(200);
		const row = ((await set.json()) as ResearchConfigList).settings.find((entry) => entry.key === "GITHUB_API_URL");
		expect(row).toMatchObject({
			set: true,
			value: "https://ghe.example.test/api",
			source: "home .env",
			path: "/fake/.env",
		});

		const unset = await call(server.token, { action: "unset", key: "GITHUB_API_URL" });
		expect(unset.status).toBe(200);
		const after = ((await unset.json()) as ResearchConfigList).settings.find((entry) => entry.key === "GITHUB_API_URL");
		expect(after).toMatchObject({ set: false, source: "default" });
		expect(cli.written().map((entry: { argv: string[] }) => entry.argv)).toEqual([
			["config", "set", "GITHUB_API_URL", "--stdin"],
			["config", "unset", "GITHUB_API_URL"],
		]);
	});

	it("stores a credential from stdin and never sends it back", async () => {
		const cli = statefulCli();
		const { server, call } = await daemon({ resolveCli: cli.resolveCli });
		const set = await call(server.token, { action: "set", key: "TAVILY_API_KEY", value: SECRET });
		const text = await set.text();
		expect(set.status).toBe(200);
		expect(text).not.toContain(SECRET);
		expect((JSON.parse(text) as ResearchConfigList).settings.find((row) => row.key === "TAVILY_API_KEY")).toMatchObject(
			{
				set: true,
				value: null,
			},
		);
		expect(fs.readFileSync(cli.state, "utf8")).toContain(SECRET);
		expect(JSON.stringify(cli.written()[0].argv)).not.toContain(SECRET);
		expect(await (await call(server.token)).text()).not.toContain(SECRET);

		const unset = await call(server.token, { action: "unset", key: "TAVILY_API_KEY" });
		expect(((await unset.json()) as ResearchConfigList).settings.find((row) => row.key === "TAVILY_API_KEY")?.set).toBe(
			false,
		);
	});

	it("rejects an unknown key and a malformed body without running a write", async () => {
		const cli = statefulCli();
		const { server, call } = await daemon({ resolveCli: cli.resolveCli });
		expect((await call(server.token, { action: "set", key: "NOT_A_RESEARCH_SETTING", value: "x" })).status).toBe(400);
		for (const body of [
			{ action: "set", key: "GITHUB_API_URL", value: "line\nbreak" },
			{ action: "set", key: "GITHUB_API_URL", value: "x".repeat(5000) },
			{ action: "set", key: "GITHUB_API_URL", value: "" },
			{ action: "set", key: "bad key; rm -rf", value: "x" },
			{ action: "set", key: "GITHUB_API_URL", value: "x", extra: 1 },
			{ action: "remove", key: "GITHUB_API_URL" },
		])
			expect((await call(server.token, body)).status).toBe(400);
		expect(cli.written()).toEqual([]);
	});

	it("refuses read-only tokens and requests without the page's own Origin", async () => {
		const cli = statefulCli();
		const { server, call, url } = await daemon({ resolveCli: cli.resolveCli });
		const change = { action: "set", key: "GITHUB_API_URL", value: "https://x.example.test" };
		for (const token of [server.remoteToken, server.viewToken, "wrong"]) {
			expect([401, 403]).toContain((await call(token)).status);
			expect([401, 403]).toContain((await call(token, change)).status);
		}
		expect((await call(server.token, change, {})).status).toBe(403);
		expect((await call(server.token, change, { Origin: "http://evil.example" })).status).toBe(403);
		expect(cli.written()).toEqual([]);
		expect((await call(server.token, change, { Origin: url })).status).toBe(200);
	});
});

describe("research settings when the CLI fails", () => {
	it("carries the CLI's own first stderr line in the 500", async () => {
		const resolveCli = fakeCli(
			`process.stderr.write("binary not found: /x/octocode-mcp. Rebuild: yarn build\\nsecond line\\n"); process.exit(1);`,
		);
		const { server, call } = await daemon({ resolveCli });
		const res = await call(server.token);
		expect(res.status).toBe(500);
		const text = await res.text();
		expect(text).toContain("binary not found: /x/octocode-mcp. Rebuild: yarn build");
		expect(text).not.toContain("second line");
	});
});

// The sibling checkout's build may be absent or have no native binary: run the real CLI only where it works.
const realCli = (() => {
	const cli = resolveOctocodeCli();
	if (!cli) return undefined;
	const probe = spawnSync(process.execPath, [cli.bin, "config", "list", "--json"], {
		env: { ...process.env, OCTOCODE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "octocode-probe-")) },
		encoding: "utf8",
		timeout: 10_000,
	});
	return probe.status === 0 ? cli : undefined;
})();

describe.skipIf(!realCli)(
	"research settings through the real octocode-mcp CLI (skipped: CLI missing or not runnable)",
	() => {
		it("lists settings, and sets and unsets a plain value in a temp home", async () => {
			const { server, call } = await daemon();
			const first = (await (await call(server.token)).json()) as ResearchConfigList;
			expect(first.settings.length).toBeGreaterThan(20);
			const set = await call(server.token, {
				action: "set",
				key: "GITHUB_API_URL",
				value: "https://ghe.example.test/api",
			});
			expect(set.status).toBe(200);
			expect(fs.readFileSync(path.join(root, "octocode-home", ".env"), "utf8")).toContain(
				"https://ghe.example.test/api",
			);
			const unset = await call(server.token, { action: "unset", key: "GITHUB_API_URL" });
			expect(unset.status).toBe(200);
			expect(fs.readFileSync(path.join(root, "octocode-home", ".env"), "utf8")).not.toContain("ghe.example.test");
		});
	},
);
