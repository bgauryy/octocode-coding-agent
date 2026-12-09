import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_OFFLINE_INTERVAL_MS } from "@octocodeai/octocode-ai/utils/retry";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../src/core/http-dispatcher.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";

describe("SettingsManager", () => {
	// A fresh folder in the system temp directory per test, so concurrent runs never share or delete each other's files.
	let testDir = "";
	let agentDir = "";
	let projectDir = "";

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "settings-manager-"));
		agentDir = join(testDir, "agent");
		projectDir = join(testDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".octocode"), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	describe("preserves externally added settings", () => {
		it("should preserve enabledModels when changing thinking level", async () => {
			// Create initial settings file
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					defaultModel: "claude-sonnet",
				}),
			);

			// Create SettingsManager (simulates Octocode starting up)
			const manager = SettingsManager.create(projectDir, agentDir);

			// Simulate user editing settings.json externally to add enabledModels
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.enabledModels = ["claude-opus-4-5", "gpt-5.2-codex"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes thinking level via Shift+Tab
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// Verify enabledModels is preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.enabledModels).toEqual(["claude-opus-4-5", "gpt-5.2-codex"]);
			expect(savedSettings.defaultThinkingLevel).toBe("high");
			expect(savedSettings.theme).toBe("dark");
			expect(savedSettings.defaultModel).toBe("claude-sonnet");
		});

		it("should preserve custom settings when changing theme", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultModel: "claude-sonnet",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User adds custom settings externally
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.shellPath = "/bin/zsh";
			currentSettings.skills = ["/path/to/extension.ts"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes theme
			manager.setTheme("light");
			await manager.flush();

			// Verify all settings preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellPath).toBe("/bin/zsh");
			expect(savedSettings.skills).toEqual(["/path/to/extension.ts"]);
			expect(savedSettings.theme).toBe("light");
		});

		it("should let in-memory changes override file changes for same key", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User externally sets thinking level to "low"
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.defaultThinkingLevel = "low";
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// But then changes it via UI to "high"
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// In-memory change should win
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.defaultThinkingLevel).toBe("high");
		});
	});

	describe("deviceId", () => {
		it("creates one global device ID and reuses it in later processes", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ deviceId: "project-device" }));
			const first = SettingsManager.create(projectDir, agentDir);

			const deviceId = first.getOrCreateDeviceId();
			await first.flush();

			expect(deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
			expect(first.getOrCreateDeviceId()).toBe(deviceId);
			expect(SettingsManager.create(projectDir, agentDir).getOrCreateDeviceId()).toBe(deviceId);
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ theme: "dark", deviceId });
		});
	});

	describe("packages migration", () => {
		it("should keep local-only skills in skills array", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					skills: ["/local/ext.ts", "./relative/ext.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPackages()).toEqual([]);
			expect(manager.getSkillPaths()).toEqual(["/local/ext.ts", "./relative/ext.ts"]);
		});

		it("should handle packages with filtering objects", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					packages: [
						"npm:simple-pkg",
						{
							source: "npm:some-package",
							skills: ["skills/oracle"],
							prompts: [],
						},
					],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			const packages = manager.getPackages();
			expect(packages).toHaveLength(2);
			expect(packages[0]).toBe("npm:simple-pkg");
			expect(packages[1]).toEqual({
				source: "npm:some-package",
				skills: ["skills/oracle"],
				prompts: [],
			});
		});
	});

	describe("reload", () => {
		it("should reload global settings from disk", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					skills: ["/before.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "light",
					skills: ["/after.ts"],
					defaultModel: "claude-sonnet",
				}),
			);

			await manager.reload();

			expect(manager.getTheme()).toBe("light");
			expect(manager.getSkillPaths()).toEqual(["/after.ts"]);
			expect(manager.getDefaultModel()).toBe("claude-sonnet");
		});

		it("should keep previous settings and report the file path when the file is invalid", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(settingsPath, "{ invalid json");
			await manager.reload();

			expect(manager.getTheme()).toBe("dark");
			expect(manager.drainErrors()).toMatchObject([{ scope: "global", path: settingsPath }]);
		});
	});

	describe("theme setting", () => {
		it("stores slash-separated automatic theme settings separately from fixed theme names", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "light/dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTheme()).toBeUndefined();
			expect(manager.getThemeSetting()).toBe("light/dark");

			manager.setTheme("solarized-light/tokyo-night");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.theme).toBe("solarized-light/tokyo-night");
		});
	});

	describe("error tracking", () => {
		it("should collect and clear load errors via drainErrors", () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			const projectSettingsPath = join(projectDir, ".octocode", "settings.json");
			writeFileSync(globalSettingsPath, "{ invalid global json");
			writeFileSync(projectSettingsPath, "{ invalid project json");

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			const errors = manager.drainErrors();

			expect(errors).toHaveLength(2);
			expect(errors).toMatchObject([
				{ scope: "global", path: globalSettingsPath },
				{ scope: "project", path: projectSettingsPath },
			]);
			expect(manager.drainErrors()).toEqual([]);
		});
	});

	describe("project trust", () => {
		it("should skip project settings when project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ theme: "project" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.isProjectTrusted()).toBe(false);
			expect(manager.getTheme()).toBe("global");
			expect(manager.getProjectSettings()).toEqual({});
		});

		it("should reload project settings after trust changes to true", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ theme: "project" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			manager.setProjectTrusted(true);

			expect(manager.isProjectTrusted()).toBe(true);
			expect(manager.getTheme()).toBe("project");
		});

		it("should fail project settings writes when project is not trusted", async () => {
			const projectSettingsPath = join(projectDir, ".octocode", "settings.json");
			writeFileSync(projectSettingsPath, JSON.stringify({ packages: ["npm:existing"] }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(() => manager.setProjectPackages(["npm:new"])).toThrow(
				"Project is not trusted; refusing to write project settings",
			);
			await manager.flush();

			expect(manager.getProjectSettings()).toEqual({});
			expect(JSON.parse(readFileSync(projectSettingsPath, "utf-8"))).toEqual({ packages: ["npm:existing"] });
		});
	});

	describe("project settings directory creation", () => {
		it("should not create .octocode folder when only reading project settings", () => {
			// Create agent dir with global settings, but NO .octocode folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .octocode folder that beforeEach created
			rmSync(join(projectDir, ".octocode"), { recursive: true });

			// Create SettingsManager (reads both global and project settings)
			const manager = SettingsManager.create(projectDir, agentDir);

			// .octocode folder should NOT have been created just from reading
			expect(existsSync(join(projectDir, ".octocode"))).toBe(false);

			// Settings should still be loaded from global
			expect(manager.getTheme()).toBe("dark");
		});

		it("should create .octocode folder when writing project settings", async () => {
			// Create agent dir with global settings, but NO .octocode folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .octocode folder that beforeEach created
			rmSync(join(projectDir, ".octocode"), { recursive: true });

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			// .octocode folder should NOT exist yet
			expect(existsSync(join(projectDir, ".octocode"))).toBe(false);

			// Write a project-specific setting
			manager.setProjectPackages([{ source: "npm:test-pkg" }]);
			await manager.flush();

			// Now .octocode folder should exist
			expect(existsSync(join(projectDir, ".octocode"))).toBe(true);

			// And settings file should be created
			expect(existsSync(join(projectDir, ".octocode", "settings.json"))).toBe(true);
		});
	});

	describe("terminal capability overrides", () => {
		it("maps explicit values and omits auto values", () => {
			const getOverrides = (terminal: NonNullable<Settings["terminal"]>) =>
				SettingsManager.inMemory({ terminal }).getTerminalCapabilityOverrides();

			expect(getOverrides({ images: false, trueColor: false, hyperlinks: false })).toEqual({
				images: null,
				trueColor: false,
				hyperlinks: false,
			});
			expect(getOverrides({ images: "kitty", trueColor: true, hyperlinks: true })).toEqual({
				images: "kitty",
				trueColor: true,
				hyperlinks: true,
			});
			expect(getOverrides({ images: "auto", trueColor: "auto", hyperlinks: "auto" })).toEqual({});
		});
	});

	describe("retry settings", () => {
		it("defaults and overrides agent retry delay cap", () => {
			expect(SettingsManager.inMemory().getRetrySettings()).toEqual({
				enabled: true,
				maxRetries: 3,
				baseDelayMs: 2000,
				maxAgentDelayMs: 60000,
				offlineIntervalMs: DEFAULT_OFFLINE_INTERVAL_MS,
			});
			const retry = {
				enabled: true,
				maxRetries: 10,
				baseDelayMs: 500,
				maxAgentDelayMs: 5000,
				offlineIntervalMs: 250,
				offlineMaxMs: 9000,
			};
			expect(SettingsManager.inMemory({ retry }).getRetrySettings()).toEqual(retry);
		});
	});

	describe("httpIdleTimeoutMs", () => {
		it("should default to 5 minutes", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		});

		it("should use merged global and project settings", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 300000 }));
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getHttpIdleTimeoutMs()).toBe(0);
		});

		it("should reject invalid timeout values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: -1 }));
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(() => manager.getHttpIdleTimeoutMs()).toThrow("Invalid httpIdleTimeoutMs setting");
		});
	});

	describe("cacheWarming", () => {
		it("defaults to idle and ignores project settings", () => {
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");

			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ cacheWarming: "off" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "streaming" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("streaming");

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "bogus" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");
		});

		it("persists the mode globally", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setCacheWarmingMode("off");
			await manager.flush();

			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("off");
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({ cacheWarming: "off" });
		});
	});

	describe("retention", () => {
		it("warns about an invalid global value and about a project file that sets it", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retention: { days: -1, sessionDays: 90 } }));
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ retention: { days: 5 } }));
			const warnings = SettingsManager.create(projectDir, agentDir, { projectTrusted: true })
				.drainWarnings()
				.map(({ scope, message }) => `${scope}: ${message}`);
			expect(warnings).toHaveLength(2);
			expect(warnings[0]).toContain('global: Setting "retention.days" must be a whole number');
			expect(warnings[1]).toContain('project: Setting "retention" is global only');
		});

		it("accepts valid values without a warning", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retention: { days: 0, sessionDays: 365 } }));
			expect(SettingsManager.create(projectDir, agentDir).drainWarnings()).toEqual([]);
		});
	});

	describe("global-only keys", () => {
		it("warns once about every global-only key a project file sets, naming the keys and the file", () => {
			const projectFile = join(projectDir, ".octocode", "settings.json");
			writeFileSync(
				projectFile,
				JSON.stringify({
					theme: "dark",
					sandbox: { mode: "auto" },
					bash: { inheritProviderKeys: true, spillMaxBytes: 1024 },
					cacheWarming: "off",
					retention: { days: 5 },
				}),
			);
			const warnings = SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).drainWarnings();
			expect(warnings).toEqual([
				{
					scope: "project",
					path: projectFile,
					message:
						'Settings "sandbox", "bash.inheritProviderKeys", "retention" and "cacheWarming" are global only; a project settings file cannot set them, so they do nothing.',
				},
			]);
		});

		it("ignores a project's fallback models, chains and request limit, and warns about them", () => {
			const projectFile = join(projectDir, ".octocode", "settings.json");
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ requestsPerMinute: 30 }));
			writeFileSync(
				projectFile,
				JSON.stringify({
					retry: { fallbackModels: ["openrouter/x"], fallbackChains: { "a/b": ["openrouter/x"] } },
					requestsPerMinute: 0,
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getRetryFallbackModels()).toEqual([]);
			expect(manager.getRetryFallbackChains()).toEqual({});
			expect(manager.getRequestsPerMinute()).toBe(30);
			expect(manager.drainWarnings()).toEqual([
				{
					scope: "project",
					path: projectFile,
					message:
						'Settings "retry.fallbackModels", "retry.fallbackChains" and "requestsPerMinute" are global only; a project settings file cannot set them, so they do nothing.',
				},
			]);
		});

		it("says nothing about keys a project may set, nor about the same keys in the global file", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ sandbox: { mode: "auto" }, cacheWarming: "off" }),
			);
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ bash: { spillMaxBytes: 1024 } }));
			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).drainWarnings()).toEqual([]);
		});
	});

	describe("externalEditor", () => {
		const originalVisual = process.env.VISUAL;
		const originalEditor = process.env.EDITOR;
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

		function setEditorEnv(visual?: string, editor?: string): void {
			if (visual === undefined) delete process.env.VISUAL;
			else process.env.VISUAL = visual;
			if (editor === undefined) delete process.env.EDITOR;
			else process.env.EDITOR = editor;
		}

		afterEach(() => {
			setEditorEnv(originalVisual, originalEditor);
			if (originalPlatform) {
				Object.defineProperty(process, "platform", originalPlatform);
			}
		});

		it("should resolve editor commands by precedence", () => {
			setEditorEnv("vim", "nano");
			expect(SettingsManager.inMemory({ externalEditor: "code --wait" }).getExternalEditorCommand()).toBe(
				"code --wait",
			);
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("vim");

			setEditorEnv(undefined, "emacs");
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("emacs");
		});

		it("should fall back to platform defaults", () => {
			setEditorEnv();
			Object.defineProperty(process, "platform", { value: "win32" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("notepad");

			Object.defineProperty(process, "platform", { value: "darwin" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");

			Object.defineProperty(process, "platform", { value: "linux" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");
		});
	});

	describe("TUI mode", () => {
		it("defaults to fullscreen and persists regular mode", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");

			manager.setTuiMode("regular");
			await manager.flush();

			expect(manager.getTuiMode()).toBe("regular");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.tuiMode).toBe("regular");
		});

		it("falls back to fullscreen for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode: "other" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");
		});

		it("does not recognize the old uiMode setting", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ uiMode: "regular" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");
		});
	});

	it("validates and persists fullscreen settings", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenExitOutput()).toBe("transcript");
		expect(manager.getFullscreenScrollbar()).toBe("auto");
		expect(manager.getFullscreenCopyOnSelect()).toBe(true);

		manager.setFullscreenExitOutput("resume-hint");
		manager.setFullscreenScrollbar("hidden");
		manager.setFullscreenCopyOnSelect(false);
		await manager.flush();
		const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
		expect(savedSettings.fullscreenExitOutput).toBe("resume-hint");
		expect(savedSettings.fullscreenScrollbar).toBe("hidden");
		expect(savedSettings.fullscreenCopyOnSelect).toBe(false);

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ fullscreenExitOutput: "nothing", fullscreenScrollbar: "sometimes" }),
		);
		const reloadedManager = SettingsManager.create(projectDir, agentDir);
		expect(reloadedManager.getFullscreenExitOutput()).toBe("transcript");
		expect(reloadedManager.getFullscreenScrollbar()).toBe("auto");
		expect(reloadedManager.getFullscreenCopyOnSelect()).toBe(true);
	});

	// Wheel scrolling defaults to auto, persists line counts, and ignores invalid values.
	it("persists fullscreen wheel scroll lines", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenWheelScrollLines()).toBe("auto");

		manager.setFullscreenWheelScrollLines(3);
		await manager.flush();
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).fullscreenWheelScrollLines).toBe(3);

		for (const [value, expected] of [
			[7.9, 7],
			[0, 1],
			[1000, 100],
			["fast", "auto"],
			[null, "auto"],
		] as const) {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ fullscreenWheelScrollLines: value }));
			expect(SettingsManager.create(projectDir, agentDir).getFullscreenWheelScrollLines()).toBe(expected);
		}
	});

	describe("outputPad", () => {
		it("should default to 1 and persist binary values", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);

			manager.setOutputPad(0);
			await manager.flush();

			expect(manager.getOutputPad()).toBe(0);
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.outputPad).toBe(0);
		});

		it("should treat unsupported outputPad values as default padding", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ outputPad: 2 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);
		});
	});

	describe("terminal.reduceMotion", () => {
		const original = process.env.OCTOCODE_REDUCE_MOTION;
		const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		// Auto motion also turns off without a terminal or in CI: pretend to be an interactive terminal.
		beforeEach(() => {
			vi.stubEnv("CI", "");
			vi.stubEnv("REDUCE_MOTION", "");
			vi.stubEnv("NO_MOTION", "");
			Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		});
		afterEach(() => {
			if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
			else delete (process.stdout as { isTTY?: boolean }).isTTY;
			vi.unstubAllEnvs();
			if (original === undefined) delete process.env.OCTOCODE_REDUCE_MOTION;
			else process.env.OCTOCODE_REDUCE_MOTION = original;
		});

		it("defaults to auto, which follows OCTOCODE_REDUCE_MOTION (1 or true)", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getReduceMotion()).toBe("auto");
			for (const [value, active] of [
				[undefined, false],
				["0", false],
				["", false],
				["1", true],
				["true", true],
				["TRUE", true],
			] as const) {
				if (value === undefined) delete process.env.OCTOCODE_REDUCE_MOTION;
				else process.env.OCTOCODE_REDUCE_MOTION = value;
				expect(manager.isReduceMotionActive()).toBe(active);
			}
		});

		it("persists an explicit choice, which wins over the environment", async () => {
			process.env.OCTOCODE_REDUCE_MOTION = "1";
			const manager = SettingsManager.create(projectDir, agentDir);

			manager.setReduceMotion(false);
			await manager.flush();
			expect(manager.getReduceMotion()).toBe(false);
			expect(manager.isReduceMotionActive()).toBe(false);
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).terminal.reduceMotion).toBe(false);

			manager.setReduceMotion(true);
			delete process.env.OCTOCODE_REDUCE_MOTION;
			await manager.flush();
			expect(SettingsManager.create(projectDir, agentDir).isReduceMotionActive()).toBe(true);

			manager.setReduceMotion("auto");
			await manager.flush();
			expect(SettingsManager.create(projectDir, agentDir).getReduceMotion()).toBe("auto");
		});

		it("treats unsupported stored values as auto", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminal: { reduceMotion: "yes" } }));
			expect(SettingsManager.create(projectDir, agentDir).getReduceMotion()).toBe("auto");
		});
	});

	describe("terminal.screenReader", () => {
		afterEach(() => vi.unstubAllEnvs());

		it("defaults to auto, which follows OCTOCODE_SCREEN_READER and holds motion still", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getScreenReader()).toBe("auto");
			vi.stubEnv("OCTOCODE_SCREEN_READER", "0");
			expect(manager.isScreenReaderActive()).toBe(false);
			vi.stubEnv("OCTOCODE_SCREEN_READER", "1");
			expect(manager.isScreenReaderActive()).toBe(true);
			expect(manager.isReduceMotionActive()).toBe(true);
		});

		it("persists an explicit choice, which wins over the environment and over reduceMotion false", async () => {
			vi.stubEnv("OCTOCODE_SCREEN_READER", "1");
			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setScreenReader(false);
			await manager.flush();
			expect(manager.isScreenReaderActive()).toBe(false);
			manager.setScreenReader(true);
			manager.setReduceMotion(false);
			await manager.flush();
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).terminal.screenReader).toBe(true);
			expect(manager.isReduceMotionActive()).toBe(true);
		});
	});

	describe("terminal.latencyFence", () => {
		afterEach(() => vi.unstubAllEnvs());

		it("is on by default, an explicit false turns it off and OCTOCODE_LATENCY_FENCE overrides it", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getLatencyFence()).toBe("auto");
			expect(manager.isLatencyFenceActive()).toBe(true);
			manager.setLatencyFence(false);
			await manager.flush();
			expect(manager.isLatencyFenceActive()).toBe(false);
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).terminal.latencyFence).toBe(false);
			vi.stubEnv("OCTOCODE_LATENCY_FENCE", "1");
			expect(manager.isLatencyFenceActive()).toBe(true);
			manager.setLatencyFence("auto");
			vi.stubEnv("OCTOCODE_LATENCY_FENCE", "0");
			expect(manager.isLatencyFenceActive()).toBe(false);
			vi.stubEnv("OCTOCODE_LATENCY_FENCE", "auto");
			expect(manager.isLatencyFenceActive()).toBe(true);
		});
	});

	describe("emoji marks", () => {
		it("are off by default and persist an opt-in", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getEmojiMarks()).toBe(false);
			manager.setEmojiMarks(true);
			await manager.flush();
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).terminal.emojiMarks).toBe(true);
			expect(SettingsManager.create(projectDir, agentDir).getEmojiMarks()).toBe(true);
		});
	});

	describe("markdown.mermaid", () => {
		it("defaults to final and persists rendering modes", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getMermaidRenderingMode()).toBe("final");

			manager.setMermaidRenderingMode("off");
			await manager.flush();

			expect(manager.getMermaidRenderingMode()).toBe("off");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.markdown.mermaid).toBe("off");
		});

		it("falls back to final for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ markdown: { mermaid: "sometimes" } }));

			expect(SettingsManager.create(projectDir, agentDir).getMermaidRenderingMode()).toBe("final");
		});

		it("reads a saved streaming value as final", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ markdown: { mermaid: "streaming" } }));

			expect(SettingsManager.create(projectDir, agentDir).getMermaidRenderingMode()).toBe("final");
		});
	});

	describe("bashBackgroundAfterSeconds", () => {
		it("defaults to 90 and reads a valid setting, including 0", () => {
			const settingsPath = join(agentDir, "settings.json");
			expect(SettingsManager.create(projectDir, agentDir).getBashBackgroundAfterSeconds()).toBe(90);
			writeFileSync(settingsPath, JSON.stringify({ bashBackgroundAfterSeconds: 30 }));
			expect(SettingsManager.create(projectDir, agentDir).getBashBackgroundAfterSeconds()).toBe(30);
			writeFileSync(settingsPath, JSON.stringify({ bashBackgroundAfterSeconds: 0 }));
			expect(SettingsManager.create(projectDir, agentDir).getBashBackgroundAfterSeconds()).toBe(0);
		});

		it("falls back to the default for a negative value", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ bashBackgroundAfterSeconds: -5 }));
			expect(SettingsManager.create(projectDir, agentDir).getBashBackgroundAfterSeconds()).toBe(90);
		});
	});

	describe("bashOutputMaxBytes", () => {
		it("defaults to the 12 KB bash result budget and reads a valid setting", () => {
			const settingsPath = join(agentDir, "settings.json");
			expect(SettingsManager.create(projectDir, agentDir).getBashOutputMaxBytes()).toBe(12_000);
			writeFileSync(settingsPath, JSON.stringify({ bashOutputMaxBytes: 8192 }));
			expect(SettingsManager.create(projectDir, agentDir).getBashOutputMaxBytes()).toBe(8192);
		});

		it("falls back to the default below 1 KB or for a non-number", () => {
			for (const value of [100, -5, "big"]) {
				writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ bashOutputMaxBytes: value }));
				expect(SettingsManager.create(projectDir, agentDir).getBashOutputMaxBytes()).toBe(12_000);
			}
		});
	});

	describe("bash.spillMaxBytes", () => {
		it("defaults to 1 GiB, and 0 lifts the cap", () => {
			const settingsPath = join(agentDir, "settings.json");
			expect(SettingsManager.create(projectDir, agentDir).getBashSpillMaxBytes()).toBe(1024 ** 3);
			writeFileSync(settingsPath, JSON.stringify({ bash: { spillMaxBytes: 4096 } }));
			expect(SettingsManager.create(projectDir, agentDir).getBashSpillMaxBytes()).toBe(4096);
			writeFileSync(settingsPath, JSON.stringify({ bash: { spillMaxBytes: 0 } }));
			expect(SettingsManager.create(projectDir, agentDir).getBashSpillMaxBytes()).toBe(0);
		});

		it("falls back to the default for a negative value or a non-number", () => {
			for (const value of [-5, "big"]) {
				writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ bash: { spillMaxBytes: value } }));
				expect(SettingsManager.create(projectDir, agentDir).getBashSpillMaxBytes()).toBe(1024 ** 3);
			}
		});
	});

	describe("shellCommandPrefix", () => {
		it("should load shellCommandPrefix from settings", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBe("shopt -s expand_aliases");
		});

		it("should return undefined when shellCommandPrefix is not set", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBeUndefined();
		});

		it("should preserve shellCommandPrefix when saving unrelated settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setTheme("light");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellCommandPrefix).toBe("shopt -s expand_aliases");
			expect(savedSettings.theme).toBe("light");
		});
	});

	describe("defaultTools", () => {
		it("loads global defaults and lets project settings replace them", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "bash"] }));

			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getDefaultTools()).toEqual([
				"read",
				"bash",
			]);

			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ defaultTools: ["grep"] }));

			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getDefaultTools()).toEqual([
				"grep",
			]);
		});

		it("preserves an empty tool list", () => {
			expect(SettingsManager.inMemory({ defaultTools: [] }).getDefaultTools()).toEqual([]);
			expect(SettingsManager.inMemory().getDefaultTools()).toBeUndefined();
		});

		it("applies +name and -name to the default selection", () => {
			expect(SettingsManager.inMemory({ defaultTools: ["+codemode", "-write"] }).getDefaultTools()).toEqual([
				"bash",
				"codemode",
			]);
			expect(SettingsManager.inMemory({ defaultTools: ["+codemode", "-bash"] }).getDefaultTools()).toEqual([
				"codemode",
			]);
			expect(SettingsManager.inMemory({ defaultTools: ["read", "+grep", "+read"] }).getDefaultTools()).toEqual([
				"read",
				"grep",
			]);
		});

		it("layers project modifiers on top of the global selection", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "bash", "+codemode"] }));
			writeFileSync(
				join(projectDir, ".octocode", "settings.json"),
				JSON.stringify({ defaultTools: ["-codemode", "+tool_search"] }),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search"]);

			manager.applyOverrides({ defaultTools: ["+codemode"] });
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search", "codemode"]);
		});

		it("applies project modifiers to the built-in defaults without a global setting", () => {
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));

			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getDefaultTools()).toEqual([
				"bash",
				"codemode",
			]);
		});
	});

	describe("getSessionDir", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBeUndefined();
		});

		it("should return global sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/tmp/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("/tmp/sessions");
		});

		it("should return project sessionDir, overriding global", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/global/sessions" }));
			writeFileSync(join(projectDir, ".octocode", "settings.json"), JSON.stringify({ sessionDir: "./sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getSessionDir()).toBe("./sessions");
		});

		it("should expand ~ in sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe(join(homedir(), "sessions"));
		});
	});

	describe("getShellPath", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("should return an absolute shellPath unchanged", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "/bin/zsh" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe("/bin/zsh");
		});

		it("should expand ~ in shellPath", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "~/.local/bin/agent-shell-sandbox" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(join(homedir(), ".local/bin/agent-shell-sandbox"));
		});

		it("should expand a bare ~ in shellPath", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "~" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(homedir());
		});
	});
});
