import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	ConfigSettingCommandSchema,
	ConfigSnapshotSchema,
	type ConfigSnapshot,
} from "@octocodeai/octocode-contracts/config";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildConfigSnapshot } from "../../src/octocode/web-daemon/config-status.ts";
import { writeConfigSetting } from "../../src/octocode/web-daemon/config-write.ts";
import { startDaemonServer, type DaemonServer } from "../../src/octocode/web-daemon/server.ts";
import { trustFolder } from "./helpers.ts";
import { isolatedEnv } from "./web-daemon-fixture.ts";

let root: string;
let agentDir: string;
let cwd: string;
const cleanup: Array<() => Promise<void> | void> = [];

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-config-limits-"));
	agentDir = path.join(root, "agent");
	cwd = path.join(root, "work");
	fs.mkdirSync(agentDir);
	fs.mkdirSync(path.join(cwd, ".octocode"), { recursive: true });
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
});
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const fn of cleanup.splice(0).reverse()) await fn();
	fs.rmSync(root, { recursive: true, force: true });
});

const globalFile = () => path.join(agentDir, "settings.json");
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));
const snapshotOf = (withCwd = false): Promise<ConfigSnapshot> =>
	buildConfigSnapshot({ agentDir, cwd: withCwd ? cwd : undefined, keychain: null });
const limit = (snapshot: ConfigSnapshot) => snapshot.settings.find((setting) => setting.key === "requestsPerMinute");

it("changes only the global terminal Auto suggestions preference and preserves sibling settings", async () => {
	const key = "terminal.nextSteps";
	const get = async () => (await snapshotOf(true)).settings.find((setting) => setting.key === key);
	fs.writeFileSync(globalFile(), JSON.stringify({ terminal: { showImages: false } }));
	trustFolder(cwd);
	fs.writeFileSync(path.join(cwd, ".octocode", "settings.json"), JSON.stringify({ terminal: { nextSteps: false } }));
	expect(await get()).toEqual({ key, value: true, default: true, source: "default" });
	expect(Value.Check(ConfigSettingCommandSchema, { key, scope: "workspace", value: true })).toBe(false);
	expect(Value.Check(ConfigSettingCommandSchema, { key, scope: "global", value: "false" })).toBe(false);
	for (const value of [false, true, null]) {
		const command = { key, scope: "global", value } as const;
		expect(Value.Check(ConfigSettingCommandSchema, command)).toBe(true);
		await writeConfigSetting(command, { agentDir, cwd });
		expect(await get()).toEqual({
			key,
			value: value ?? true,
			default: true,
			source: value === null ? "default" : "global",
		});
		expect(readJson(globalFile())).toEqual({
			terminal: { showImages: false, ...(value === null ? {} : { nextSteps: value }) },
		});
	}
});

describe("requestsPerMinute on the web", () => {
	it("shows the default as the effective value and saves, clears and zeroes it", async () => {
		expect(limit(await snapshotOf())).toEqual({ key: "requestsPerMinute", value: 20, default: 20, source: "default" });
		await writeConfigSetting({ key: "requestsPerMinute", scope: "global", value: 45 }, { agentDir });
		expect(readJson(globalFile())).toEqual({ requestsPerMinute: 45 });
		expect(limit(await snapshotOf())).toEqual({ key: "requestsPerMinute", value: 45, default: 20, source: "global" });
		await writeConfigSetting({ key: "requestsPerMinute", scope: "global", value: 0 }, { agentDir });
		expect(limit(await snapshotOf())).toMatchObject({ value: 0, source: "global" });
		await writeConfigSetting({ key: "requestsPerMinute", scope: "global", value: null }, { agentDir });
		expect(readJson(globalFile())).toEqual({});
		expect(limit(await snapshotOf())).toMatchObject({ value: 20, source: "default" });
	});

	it("refuses a workspace write: the limit is global only", async () => {
		trustFolder(cwd);
		fs.writeFileSync(globalFile(), JSON.stringify({ requestsPerMinute: 30 }));
		await expect(
			writeConfigSetting({ key: "requestsPerMinute", scope: "workspace", value: 5 }, { agentDir, cwd }),
		).rejects.toMatchObject({ status: 400 });
		expect(limit(await snapshotOf(true))).toMatchObject({ value: 30, source: "global" });
	});

	it("accepts only an integer of 0 or more", () => {
		const command = (value: unknown) => ({ key: "requestsPerMinute", scope: "global", value });
		for (const good of [0, 1, 20, null]) expect(Value.Check(ConfigSettingCommandSchema, command(good))).toBe(true);
		for (const bad of [-1, 1.5, "5", 1e9, undefined, Number.NaN])
			expect(Value.Check(ConfigSettingCommandSchema, command(bad)), String(bad)).toBe(false);
	});

	it("is changed through the daemon route and answers with the fresh snapshot", async () => {
		const { env } = isolatedEnv();
		const server: DaemonServer = await startDaemonServer({
			env,
			onActivity: () => {},
			config: () => snapshotOf(),
			writeSetting: (command) => writeConfigSetting(command, { agentDir }),
			onDrain: () => {},
		});
		cleanup.push(() => server.close());
		const post = (value: unknown) =>
			fetch(`http://127.0.0.1:${server.port}/api/admin/config/settings`, {
				method: "POST",
				headers: { Authorization: `Bearer ${server.token}`, "content-type": "application/json" },
				body: JSON.stringify({ key: "requestsPerMinute", scope: "global", value }),
			});
		expect((await post(-3)).status).toBe(400);
		expect(fs.existsSync(globalFile())).toBe(false);
		const response = await post(12);
		expect(response.status).toBe(200);
		expect(limit((await response.json()) as ConfigSnapshot)).toMatchObject({ value: 12, source: "global" });
	});
});

describe("tier routes on the web", () => {
	it("omits routes without a startup model", async () => {
		expect((await snapshotOf()).routes).toBeUndefined();
	});

	it("states what each purpose and profile runs on, and what chose it", async () => {
		vi.stubEnv("OPENAI_API_KEY", "sk-test-not-real");
		fs.writeFileSync(
			globalFile(),
			JSON.stringify({
				defaultProvider: "openai",
				defaultModel: "gpt-5",
				subagents: { models: { small: "openai/gpt-5-mini" } },
			}),
		);
		const snapshot = await snapshotOf();
		expect(Value.Check(ConfigSnapshotSchema, snapshot)).toBe(true);
		expect(snapshot.routes?.sessionModel).toBe("openai/gpt-5");
		expect(snapshot.routes?.small).toContain("openai/gpt-5-mini");
		expect(snapshot.routes?.small).toContain("subagents.models.small");
		expect(snapshot.routes?.large).toContain("openai/gpt-5");
		expect(snapshot.routes?.profiles.length).toBeGreaterThan(0);
		for (const profile of snapshot.routes?.profiles ?? []) expect(profile.runs).not.toBe("");
	});
});
