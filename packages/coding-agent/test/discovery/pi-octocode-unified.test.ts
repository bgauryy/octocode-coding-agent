import "../mcp-host.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { InMemoryModelsStore } from "@octocodeai/octocode-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { configDiscovery, discoveryInput } from "../../src/core/discovery/service.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { providerSourceGate } from "../../src/core/provider-sources/index.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { showModelsPage } from "../../src/modes/rust-tui/host/models-page.ts";
import type { ProviderManagerHost } from "../../src/modes/rust-tui/host/provider-manager-host.ts";
import { installOctocodeDiscovery } from "../../src/octocode/discovery/index.ts";
import { loadHooks } from "../../src/octocode/hooks/config.ts";

function write(file: string, content: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

describe("unified .pi + .octocode global and workspace discovery", () => {
	let home: string;
	let agentDir: string;
	let workspace: string;
	let subpkg: string;

	beforeEach(() => {
		installOctocodeDiscovery();
		home = mkdtempSync(join(tmpdir(), "octocode-unified-home-"));
		agentDir = join(home, ".octocode", "octocodecode");
		workspace = join(home, "repo");
		subpkg = join(workspace, "packages", "app");
		mkdirSync(join(workspace, ".git"), { recursive: true });
		mkdirSync(subpkg, { recursive: true });
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("OCTOCODE_HOME", "");
		vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", "");
		vi.stubEnv("PI_CUSTOM_API_KEY", "sk-from-pi-env");
		providerSourceGate.set({});
	});

	afterEach(() => {
		providerSourceGate.set({});
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	it("aggregates Pi-format and JSONC models.json across global & workspace .pi and .octocode, rescues sibling files when one is broken, and shows all models in /models", async () => {
		// 1. Broken primary ~/.octocode/octocodecode/models.json does NOT block sibling global/workspace files.
		write(join(agentDir, "models.json"), "{ invalid json ");

		// 2. Global ~/.octocode/models.json + ~/.octocode/agent/models.json
		write(join(home, ".octocode", "models.json"), {
			providers: {
				"octo-global-root": {
					baseUrl: "https://octo-root.example.com/v1",
					api: "openai-completions",
					apiKey: "sk-octo-root",
					models: [{ id: "octo-root-m1" }],
				},
			},
		});
		write(join(home, ".octocode", "agent", "models.json"), {
			providers: {
				"octo-global-agent": {
					baseUrl: "https://octo-agent.example.com/v1",
					api: "openai-completions",
					apiKey: "sk-octo-agent",
					models: [{ id: "octo-agent-m1" }],
				},
			},
		});

		// 3. Global ~/.pi/agent/models.json with JSONC /* ... */ comments, Pi aliases, bare env-var apiKey, and official openrouter extra models!
		write(
			join(home, ".pi", "agent", "models.json"),
			`{
				/* Pi-format models.json with block comments */
				"providers": {
					"pi-gateway": {
						"url": "https://pi-gw.example.com/v1",
						"type": "openai-completions",
						"apiKey": "PI_CUSTOM_API_KEY",
						"models": [
							{
								"id": "pi-vision-pro",
								"contextLength": 256000,
								"maxOutputTokens": 32000,
								"vision": true,
							},
						],
					},
					"pi-unkeyed": {
						"baseUrl": "https://unkeyed-pi.example.com/v1",
						"api": "openai-completions",
						"models": [{ "id": "pi-needs-key-model" }],
					},
					"openrouter": {
						"models": [{ "id": "custom/pi-extra-openrouter" }],
					},
				},
			}`,
		);

		// 4. Workspace .pi/agent/models.json and .octocode/models.json at repo root, loaded from subdirectory!
		write(join(workspace, ".pi", "agent", "models.json"), {
			providers: {
				"pi-ws-agent": {
					baseUrl: "https://pi-ws.example.com/v1",
					api: "openai-completions",
					apiKey: "sk-pi-ws",
					models: [{ id: "pi-ws-m1" }],
				},
			},
		});
		write(join(workspace, ".octocode", "models.json"), {
			providers: {
				"octo-ws": {
					baseUrl: "https://octo-ws.example.com/v1",
					api: "openai-completions",
					apiKey: "sk-octo-ws",
					models: [{ id: "octo-ws-m1" }],
				},
			},
		});

		const runtime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			credentials: AuthStorage.inMemory(),
			modelsStore: new InMemoryModelsStore(),
			project: { cwd: subpkg, isTrusted: () => true },
			liveReload: false,
		});

		expect(runtime.getModel("octo-global-root", "octo-root-m1")).toBeUndefined();
		expect(runtime.getModel("octo-global-agent", "octo-agent-m1")).toBeUndefined();
		expect(runtime.getModel("pi-ws-agent", "pi-ws-m1")).toBeDefined();
		expect(runtime.getModel("octo-ws", "octo-ws-m1")).toBeDefined();
		expect(runtime.getModel("openrouter", "custom/pi-extra-openrouter")).toBeDefined();

		const piVision = runtime.getModel("pi-gateway", "pi-vision-pro");
		expect(piVision).toMatchObject({
			contextWindow: 256000,
			maxTokens: 32000,
			input: ["text", "image"],
		});
		const auth = await runtime.getAuth("pi-gateway");
		expect(auth).toMatchObject({ auth: { apiKey: "sk-from-pi-env" }, source: "PI_CUSTOM_API_KEY" });
		expect(runtime.getError()).toContain("Failed to parse models.json: invalid JSON");

		// Verify /models renders ready models, unkeyed models.json providers (with Pi provenance + needs key), and broken-file alerts!
		const settingsManager = SettingsManager.inMemory();
		let capturedPage: Parameters<NonNullable<ProviderManagerHost["showManagePage"]>>[0] | undefined;
		const host = {
			session: {
				model: piVision,
				modelRuntime: runtime,
				settingsManager,
				scopedModels: [],
				setScopedModels: () => {},
				setModel: async () => {},
			},
			getLoginProviderOptions: () => [],
			showStatus: () => {},
			showWarning: () => {},
			showError: () => {},
			updateAvailableProviderCount: () => {},
			showManagePage: async (options: Parameters<NonNullable<ProviderManagerHost["showManagePage"]>>[0]) => {
				capturedPage = options;
				return undefined;
			},
			showSelectorDialog: async () => undefined,
			showInputDialog: async () => undefined,
			showConfirmDialog: async () => false,
		} as unknown as ProviderManagerHost;

		await showModelsPage(host);
		expect(capturedPage).toBeDefined();
		const allRows = capturedPage!.sections.flatMap((s) => s.rows.map((r) => `${r.name} [${r.badge}]`));
		const allHeadings = capturedPage!.sections.map((s) => s.heading);
		expect(allRows).toEqual(
			expect.arrayContaining([
				"pi-vision-pro [✓ ready]",
				"pi-needs-key-model [▲ needs action]",
				"custom/pi-extra-openrouter [▲ needs action]",
				"pi-ws-m1 [✓ ready]",
				"octo-ws-m1 [✓ ready]",
			]),
		);
		expect(allHeadings.some((h) => h.includes("Pi · ~/.pi/agent/models.json") && h.includes("needs key"))).toBe(true);
		expect(capturedPage!.alerts?.some((a) => a.includes("Failed to parse models.json: invalid JSON"))).toBe(true);
	});

	it("discovers skills, MCP configs, and hooks across global & workspace .pi and .octocode folders", () => {
		// Skills across global & workspace .octocode and .pi (both skills/ and agent/skills/, plus repo root from subpkg)
		for (const [dir, name] of [
			[join(home, ".octocode", "agent", "skills", "octo-global-agent-skill"), "octo-global-agent-skill"],
			[join(home, ".octocode", "skills", "octo-global-skill"), "octo-global-skill"],
			[join(home, ".pi", "agent", "skills", "pi-global-agent-skill"), "pi-global-agent-skill"],
			[join(home, ".pi", "skills", "pi-global-skill"), "pi-global-skill"],
			[join(workspace, ".octocode", "skills", "octo-repo-skill"), "octo-repo-skill"],
			[join(subpkg, ".octocode", "agent", "skills", "octo-sub-agent-skill"), "octo-sub-agent-skill"],
			[join(workspace, ".pi", "skills", "pi-repo-skill"), "pi-repo-skill"],
			[join(subpkg, ".pi", "agent", "skills", "pi-sub-agent-skill"), "pi-sub-agent-skill"],
		] as const) {
			write(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test skill ${name}\n---\nBody`);
		}

		const skillNames = configDiscovery
			.discover(
				"skill",
				discoveryInput({
					cwd: subpkg,
					agentDir,
					home,
					projectTrusted: true,
					piRoots: [join(home, ".pi", "agent"), join(home, ".pi")],
				}),
			)
			.filter((item) => item.loaded)
			.map((item) => item.name);

		expect(skillNames).not.toContain("octo-global-agent-skill");
		expect(skillNames).not.toContain("octo-sub-agent-skill");
		expect(skillNames).toEqual(
			expect.arrayContaining([
				"octo-global-skill",
				"pi-global-agent-skill",
				"pi-global-skill",
				"octo-repo-skill",
				"pi-repo-skill",
				"pi-sub-agent-skill",
			]),
		);

		// MCP servers across global & workspace .pi and .octocode (including agent/mcp.json)
		write(join(home, ".pi", "mcp.json"), { mcpServers: { piGlobalRoot: { command: "echo" } } });
		write(join(home, ".pi", "agent", "mcp.json"), { mcpServers: { piGlobalAgent: { command: "echo" } } });
		write(join(home, ".octocode", "agent", "mcp.json"), { mcpServers: { octoGlobalAgent: { command: "echo" } } });
		write(join(home, ".octocode", "mcp.json"), { mcpServers: { octoGlobalRoot: { command: "echo" } } });
		write(join(workspace, ".pi", "mcp.json"), { mcpServers: { piRepoRoot: { command: "echo" } } });
		write(join(subpkg, ".pi", "agent", "mcp.json"), { mcpServers: { piSubAgent: { command: "echo" } } });
		write(join(subpkg, ".octocode", "agent", "mcp.json"), { mcpServers: { octoSubAgent: { command: "echo" } } });
		write(join(subpkg, ".octocode", "mcp.json"), { mcpServers: { octoSubRoot: { command: "echo" } } });

		const mcpServers = configDiscovery
			.discover(
				"mcp",
				discoveryInput({
					cwd: subpkg,
					agentDir,
					home,
					projectTrusted: true,
					piRoots: [join(home, ".pi", "agent"), join(home, ".pi")],
				}),
			)
			.filter((item) => item.loaded)
			.map((item) => item.name);
		expect(mcpServers).not.toContain("octoGlobalAgent");
		expect(mcpServers).not.toContain("octoSubAgent");
		expect(mcpServers).toEqual(
			expect.arrayContaining([
				"piGlobalRoot",
				"piGlobalAgent",
				"octoGlobalRoot",
				"piRepoRoot",
				"piSubAgent",
				"octoSubRoot",
			]),
		);

		// JSON command hooks across global & workspace .pi and .octocode, honoring /harness Pi switch
		const hookPayload = (cmd: string) => ({
			hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: cmd }] }] },
		});
		write(join(home, ".pi", "agent", "hooks.json"), hookPayload("echo pi-global-agent"));
		write(join(home, ".octocode", "agent", "hooks.json"), hookPayload("echo octo-global-agent"));
		write(join(workspace, ".pi", "hooks.json"), hookPayload("echo pi-repo"));
		write(join(subpkg, ".octocode", "agent", "hooks.json"), hookPayload("echo octo-sub-agent"));

		write(join(subpkg, ".octocode", "hooks.json"), hookPayload("echo octo-sub"));
		const loadedOn = loadHooks(subpkg, true, home);
		const commandsOn = loadedOn.config.PreToolUse.flatMap((g) => g.hooks.map((h) => ("command" in h ? h.command : "")));
		expect(commandsOn).toEqual(expect.arrayContaining(["echo pi-global-agent", "echo pi-repo", "echo octo-sub"]));

		// Turning off Pi harness switch disables .pi hooks while keeping .octocode hooks active
		const loadedPiOff = loadHooks(subpkg, true, home, {
			toggles: { "harness:pi": false },
		});
		const commandsPiOff = loadedPiOff.config.PreToolUse.flatMap((g) =>
			g.hooks.map((h) => ("command" in h ? h.command : "")),
		);
		expect(commandsPiOff).not.toContain("echo octo-global-agent");
		expect(commandsPiOff).not.toContain("echo octo-sub-agent");
		expect(commandsPiOff).toContain("echo octo-sub");
		expect(commandsPiOff).not.toContain("echo pi-global-agent");
		expect(commandsPiOff).not.toContain("echo pi-repo");
	});
});
