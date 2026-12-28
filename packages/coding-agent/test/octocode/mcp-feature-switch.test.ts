import "../mcp-host.ts";
import fs from "node:fs";
import path from "node:path";
import { createFauxCore, fauxAssistantMessage, getCurrentTools } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import type { FeatureRegister } from "../../src/core/features/index.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "../../src/core/settings-diagnostics.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { buildAgentArgs } from "../../src/octocode/subagents/process/session.ts";
import { loadProfiles } from "../../src/octocode/subagents/profiles.ts";
import { createTestSession } from "../helpers/session.ts";
import { tmp } from "./helpers.ts";
import { testFeatures } from "../helpers/features.ts";
import { nativeFeatureSet } from "../helpers/native-features.ts";

/**
 * A user-level `fixture` entry in the global mcp.json, as the developer has, and a leftover `extensions` key of an
 * older settings file. MCP is core: the key is ignored with one settings warning, every session keeps the `mcp` tool and
 * the servers' tools, no switch lists MCP, and only `--no-mcp` turns it off.
 */
const SERVER = path.join(import.meta.dirname, "fixtures", "docs-mcp.mjs");
const OFF = ["-builtin:mcp"];

afterEach(() => vi.unstubAllEnvs());

function workspace() {
	const root = tmp("octocode-mcp-switch-");
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	for (const dir of [cwd, agentDir, home]) fs.mkdirSync(dir);
	fs.mkdirSync(path.join(cwd, ".git"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("OCTOCODE_HOME", path.join(home, ".octocode"));
	vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("OCTOCODE_OFFLINE", "1");
	// The user's global file: a `fixture` entry that runs a server of its own.
	fs.writeFileSync(
		path.join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [SERVER] } } }),
	);
	const writeSettings = (features: string[] | undefined) =>
		features && fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ extensions: features }));
	return { root, cwd, agentDir, writeSettings };
}

/** The tools a session declares to the model, and the loader's startup warnings, with the settings file as written. */
async function startSession(role: "main" | "researcher", features: string[] | undefined, disabledFeatures?: string[]) {
	const w = workspace();
	w.writeSettings(features);
	vi.stubEnv("OCTOCODE_SUBAGENT", role === "main" ? "0" : "1");
	const faux = createFauxCore({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 4096 }],
	});
	const provider: FeatureRegister = (api) => {
		api.providers.register("faux", {
			name: "Faux",
			api: faux.api,
			baseUrl: "http://127.0.0.1:0",
			apiKey: "test",
			models: faux.models,
			streamSimple: faux.streamSimple,
		} as never);
	};
	const settingsManager = SettingsManager.create(w.cwd, w.agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd: w.cwd,
		agentDir: w.agentDir,
		settingsManager,
		nativeFeatures: nativeFeatureSet(),
		features: testFeatures([{ name: "faux-provider", factory: provider }]),
		...(disabledFeatures ? { disabledFeatures } : {}),
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		noSkills: true,
	});
	await resourceLoader.reload();
	const selection =
		role === "main"
			? parseArgs([])
			: parseArgs(
					buildAgentArgs(loadProfiles(w.cwd, w.agentDir, false, {}).get(role), undefined, {
						dir: path.join(w.root, "session"),
						id: "switch",
					}),
				);
	const { session } = await createTestSession({
		cwd: w.cwd,
		agentDir: w.agentDir,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(w.cwd),
		...(selection.tools ? { tools: selection.tools } : {}),
		...(selection.excludeTools ? { excludeTools: selection.excludeTools } : {}),
	});
	try {
		await session.bindFeatures({ mode: "json", shutdownHandler: () => undefined } as never);
		await session.setModel(session.modelRuntime.getModel("faux", "faux-1")!);
		let declared: string[] = [];
		// The first prompt waits up to 10 s for the server; a slow start joins a later prompt.
		for (let attempt = 0; attempt < 6; attempt++) {
			faux.setResponses([
				(context) => {
					declared = getCurrentTools(context.messages).map((tool) => tool.name);
					return fauxAssistantMessage("ok");
				},
			]);
			await session.prompt("Which tools do you have?");
			if (disabledFeatures || declared.some((name) => name.startsWith("mcp__fixture__"))) break;
		}
		// Startup reports each settings diagnostic once, though the loader reloads the file.
		const settingsWarnings = deduplicateDiagnostics(collectSettingsDiagnostics(settingsManager)).map(
			(entry) => entry.message,
		);
		return { declared, settingsWarnings, settingsFile: path.join(w.agentDir, "settings.json") };
	} finally {
		await session.featureHost.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
}

describe("a user `fixture` entry in the global mcp.json", () => {
	it.each(["main", "researcher"] as const)(
		"declares the mcp tool and the server's tools in the %s session",
		async (role) => {
			const { declared, settingsWarnings } = await startSession(role, undefined);
			expect(declared).toContain("mcp");
			expect(declared).toContain("mcp__fixture__lookup");
			expect(settingsWarnings).toEqual([]);
		},
		60_000,
	);

	it.each(["main", "researcher"] as const)(
		"still declares them in the %s session when a leftover `extensions` key holds `-builtin:mcp`, which is no longer read and is reported as an ignored key",
		async (role) => {
			const { declared, settingsWarnings, settingsFile } = await startSession(role, OFF);
			expect(declared).toContain("mcp");
			expect(declared).toContain("mcp__fixture__lookup");
			// Settings files are not migrated any more: the old switch is an unknown key, left in place and named once.
			expect(settingsWarnings).toEqual([expect.stringContaining("1 ignored key (extensions)")]);
			expect(JSON.parse(fs.readFileSync(settingsFile, "utf8"))).toHaveProperty("extensions");
		},
		60_000,
	);

	it("is removed by `--no-mcp`, the operator's switch", async () => {
		const { declared } = await startSession("main", undefined, ["mcp"]);
		expect(declared).not.toContain("mcp");
		expect(declared.filter((name) => name.startsWith("mcp__"))).toEqual([]);
	}, 60_000);
});
