import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HarnessListSchema, HarnessPreviewSchema } from "@octocodeai/octocode-contracts/config";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfiguration } from "../../src/configuration/index.ts";
import { runConfigWords } from "../../src/configuration/command.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { listHarness, switchHarness } from "../../src/octocode/web-daemon/harness-config.ts";
import { previewHarness } from "../../src/octocode/web-daemon/harness-preview.ts";
import { ConfigWriteError } from "../../src/octocode/web-daemon/config-write.ts";

let root: string;
let home: string;
let agentDir: string;
const options = () => ({ agentDir, home, actor: "web:test" });
const catalog = () =>
	createConfiguration({
		cwd: agentDir,
		agentDir,
		home,
		settings: SettingsManager.create(agentDir, agentDir, { projectTrusted: false }),
		projectTrusted: false,
	});

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-interfaces-"));
	home = path.join(root, "user");
	agentDir = path.join(home, ".octocode", "octocodecode");
	fs.mkdirSync(agentDir, { recursive: true });
	vi.stubEnv("HOME", home);
	vi.stubEnv("OCTOCODE_HOME", agentDir);
	vi.stubEnv("OCTOCODE_OFFLINE", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("agent rows in the Harness panel and the CLI", () => {
	it("lists every agent in the panel with the definition the CLI shows", async () => {
		const list = await listHarness({ agentDir, home });
		expect(Value.Check(HarnessListSchema, list)).toBe(true);
		const rows = list.rows.filter((row) => row.kind === "agent");
		expect(rows.map((row) => row.id)).toEqual(
			expect.arrayContaining(["agent:main", "agent:general", "agent:reviewer"]),
		);
		const cli = await runConfigWords(catalog(), ["list", "agent", "--json"], "octocode configuration");
		const entries = cli.json as Array<{
			id: string;
			description?: string;
			value: unknown;
			appliesWhen: string;
			setBy: string;
		}>;
		expect(rows.map((row) => row.id)).toEqual(entries.map((entry) => entry.id));
		for (const row of rows) {
			const entry = entries.find((candidate) => candidate.id === row.id)!;
			expect(row.agent).toEqual(entry.value);
			expect(row.description).toBe(entry.description);
			expect(row.appliesWhen).toBe(entry.appliesWhen);
			expect(row.setBy).toBe(entry.setBy === "project" ? "workspace" : entry.setBy);
			expect(row.on).toBe((entry.value as { enabled?: boolean }).enabled !== false);
		}
	});

	it("prints the resolved definition in `get`, not a JSON blob", async () => {
		const out = await runConfigWords(catalog(), ["get", "agent:reviewer"], "octocode configuration");
		const text = out.lines.join("\n");
		expect(text).toMatch(/runs as: specialist/);
		expect(text).toMatch(/model: /);
		expect(text).toMatch(/tools: .*bash/);
		expect(text).toMatch(/skills: /);
		expect(text).not.toContain('"provenance"');
	});

	it("marks the main session locked in the panel", async () => {
		const main = (await listHarness({ agentDir, home })).rows.find((row) => row.id === "agent:main");
		expect(main?.locked).toBeTruthy();
	});
});

describe("editing an agent from the panel", () => {
	it("previews the document change through the catalog before anything is written", async () => {
		const preview = await previewHarness("agent:reviewer", { agentDir, home }, { on: false, scope: "global" });
		expect(Value.Check(HarnessPreviewSchema, preview)).toBe(true);
		expect(preview.baseRevision).toBe("absent");
		expect(preview.lines.join("\n")).toContain("agents.reviewer.enabled");
		expect(fs.existsSync(path.join(agentDir, "harness.json"))).toBe(false);
	});

	it("applies the previewed revision and refuses a file that changed since", async () => {
		const preview = await previewHarness("agent:reviewer", { agentDir, home }, { on: false, scope: "global" });
		fs.writeFileSync(
			path.join(agentDir, "harness.json"),
			JSON.stringify({ version: 1, agents: { other: { enabled: false } } }),
		);
		await expect(
			switchHarness(
				{ id: "agent:reviewer", on: false, scope: "global", baseRevision: preview.baseRevision },
				options(),
			),
		).rejects.toBeInstanceOf(ConfigWriteError);
		const fresh = await previewHarness("agent:reviewer", { agentDir, home }, { on: false, scope: "global" });
		const list = await switchHarness(
			{ id: "agent:reviewer", on: false, scope: "global", baseRevision: fresh.baseRevision },
			options(),
		);
		expect(list.rows.find((row) => row.id === "agent:reviewer")).toMatchObject({
			on: false,
			appliesWhen: "next-session",
		});
		const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "harness.json"), "utf8"));
		expect(saved.agents).toEqual({ other: { enabled: false }, reviewer: { enabled: false } });
	});
});
