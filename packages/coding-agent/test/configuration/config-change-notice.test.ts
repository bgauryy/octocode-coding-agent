import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfiguration } from "../../src/configuration/index.ts";
import { type ConfigChangeNotice, onConfigChange } from "../../src/octocode/events/config-change.ts";
import { type Sandbox, createSandbox } from "../discovery/fixtures.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { configuration, globalSettingsFile, projectSettingsFile } from "./helpers.ts";

let sandbox: Sandbox;
let notices: ConfigChangeNotice[];
let stop: () => void;
beforeEach(() => {
	sandbox = createSandbox();
	notices = [];
	stop = onConfigChange((notice) => notices.push(notice));
});
afterEach(() => {
	stop();
	sandbox.cleanup();
});

describe("a saved configuration change is announced", () => {
	it("names the user settings file after a global settings write, and no value", async () => {
		await configuration(sandbox).apply({ verb: "set", id: "retry.maxRetries", value: "7654" });
		expect(notices).toEqual([{ source: "user_settings", file: globalSettingsFile(sandbox) }]);
		expect(JSON.stringify(notices)).not.toContain("7654");
	});

	it("names the project settings file after a project settings write", async () => {
		await configuration(sandbox).apply({ verb: "set", id: "retry.maxRetries", value: "3", scope: "project" });
		expect(notices).toEqual([{ source: "project_settings", file: projectSettingsFile(sandbox) }]);
	});

	it("announces nothing when the write fails", async () => {
		fs.mkdirSync(sandbox.agentDir, { recursive: true });
		fs.writeFileSync(globalSettingsFile(sandbox), "[1, 2]");
		await expect(configuration(sandbox).apply({ verb: "set", id: "retry.maxRetries", value: "3" })).rejects.toThrow();
		expect(notices).toEqual([]);
	});

	it("announces nothing for a refused change", async () => {
		const result = await configuration(sandbox).apply({ verb: "set", id: "retry.maxRetries", value: "not a number" });
		expect(result.status).toBe("refused");
		expect(notices).toEqual([]);
	});
});

describe("a harness document write is announced", () => {
	it("names the harness file of the scope that was saved", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-notice-"));
		try {
			fs.mkdirSync(path.join(root, "work"), { recursive: true });
			const catalog = createConfiguration({
				cwd: path.join(root, "work"),
				agentDir: path.join(root, "agent"),
				home: root,
				projectTrusted: true,
				settings: SettingsManager.inMemory(),
			});
			const result = await catalog.apply({ verb: "disable", id: "agent:reviewer", scope: "project" });
			expect(result.status).toBe("applied");
			expect(notices).toEqual([
				{ source: "project_settings", file: path.join(root, "work", ".octocode", "harness.json") },
			]);
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
