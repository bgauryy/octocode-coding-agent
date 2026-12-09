import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { isRunnerActive } from "../src/octocode/external/runner-selection.ts";
import { RUNNERS } from "../src/octocode/external/runners.ts";

describe("settings migrations at load", () => {
	let root: string;
	let agent: string;
	let project: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "settings-migrations-"));
		agent = path.join(root, "agent");
		project = path.join(root, "project");
		fs.mkdirSync(agent);
		fs.mkdirSync(path.join(project, ".octocode"), { recursive: true });
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	const globalFile = () => path.join(agent, "settings.json");
	const projectFile = () => path.join(project, ".octocode", "settings.json");
	const open = (projectTrusted = false) => SettingsManager.create(project, agent, { projectTrusted });

	it("turns an explicit externalAgents: true without a selection into the runners it meant, once", () => {
		const original = JSON.stringify({ externalAgents: true, defaultModel: "one" });
		fs.writeFileSync(globalFile(), original);
		const settings = open();
		expect(fs.readFileSync(`${globalFile()}.bak`, "utf8")).toBe(original);
		const written = JSON.parse(fs.readFileSync(globalFile(), "utf8"));
		expect(written).toEqual({
			externalAgents: true,
			defaultModel: "one",
			enabledExternalAgents: [...RUNNERS.map((runner) => runner.id), "octocode"],
		});
		for (const runner of RUNNERS) expect(isRunnerActive(settings, runner.id)).toBe(true);
		const after = fs.readFileSync(globalFile(), "utf8");
		const stamp = fs.statSync(globalFile()).mtimeMs;
		open();
		expect(fs.existsSync(`${globalFile()}.bak.1`)).toBe(false);
		expect(fs.readFileSync(globalFile(), "utf8")).toBe(after);
		expect(fs.statSync(globalFile()).mtimeMs).toBe(stamp);
	});

	it("keeps the file's own ACP agents selected beside the runners, and leaves its CLI entries out", () => {
		const externalModels = [
			{ id: "my-acp", kind: "acp", command: "my-acp" },
			{ id: "my-cli", kind: "cli", command: "my-cli" },
		];
		fs.writeFileSync(globalFile(), JSON.stringify({ externalAgents: true, externalModels }));
		open();
		expect(JSON.parse(fs.readFileSync(globalFile(), "utf8"))).toEqual({
			externalAgents: true,
			externalModels,
			enabledExternalAgents: [...RUNNERS.map((runner) => runner.id), "octocode", "my-acp"],
		});
	});

	it.each([
		["off", '{"externalAgents":false}'],
		["an explicit empty selection", '{ "externalAgents": true, "enabledExternalAgents": [] }'],
		["no external keys", '{\n\t"defaultModel": "one"\n}'],
	])("leaves a file with %s byte for byte", (_name, text) => {
		fs.writeFileSync(globalFile(), text);
		const settings = open();
		expect(fs.readFileSync(globalFile(), "utf8")).toBe(text);
		if (text.includes("[]")) expect(isRunnerActive(settings, "codex")).toBe(false);
	});

	it("never rewrites a project file: untrusted it is not read, and the key is global only", () => {
		const text = JSON.stringify({ externalAgents: true });
		fs.writeFileSync(projectFile(), text);
		open(false);
		expect(fs.readFileSync(projectFile(), "utf8")).toBe(text);
		open(true);
		expect(fs.readFileSync(projectFile(), "utf8")).toBe(text);
	});

	it("treats a missing selection as no runner once the fallback is gone", () => {
		const settings = SettingsManager.inMemory({ externalAgents: false });
		settings.setExternalAgents(true);
		expect(isRunnerActive(settings, "codex")).toBe(false);
	});

	describe("subagents.maxCost became limits.cost.max", () => {
		const migrated = () => JSON.parse(fs.readFileSync(globalFile(), "utf8"));

		it("copies the value once and drops the old key", () => {
			fs.writeFileSync(globalFile(), JSON.stringify({ subagents: { maxCost: 3, maxChildren: 2 } }));
			open();
			expect(migrated()).toEqual({ subagents: { maxChildren: 2 }, limits: { cost: { max: 3 } } });
			const after = fs.readFileSync(globalFile(), "utf8");
			open();
			expect(fs.readFileSync(globalFile(), "utf8")).toBe(after);
		});

		it("keeps the lower of two values and removes an emptied subagents block", () => {
			fs.writeFileSync(
				globalFile(),
				JSON.stringify({ subagents: { maxCost: 5 }, limits: { cost: { max: 2, warnAt: 1 } } }),
			);
			open();
			expect(migrated()).toEqual({ limits: { cost: { max: 2, warnAt: 1 } } });
			fs.writeFileSync(globalFile(), JSON.stringify({ subagents: { maxCost: 1 }, limits: { cost: { max: 4 } } }));
			open();
			expect(migrated()).toEqual({ limits: { cost: { max: 1 } } });
		});

		it("refuses a project file's key with a warning naming the new one, and leaves the file alone", () => {
			const text = JSON.stringify({ subagents: { maxCost: 3 } });
			fs.writeFileSync(projectFile(), text);
			const settings = open(true);
			expect(fs.readFileSync(projectFile(), "utf8")).toBe(text);
			expect(settings.drainWarnings().some((warning) => warning.message.includes("limits.cost.max"))).toBe(true);
		});
	});
});
