import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { resolveAgents } from "../../src/octocode/harness-agents/resolve.ts";
import { childCatalog, childMcpDefer, generalServers } from "../../src/octocode/subagents/general-defaults.ts";
import { GENERAL_PROFILE, loadProfiles, profileTools } from "../../src/octocode/subagents/profiles.ts";

const GOLDEN = path.join(import.meta.dirname, "fixtures", "bundled-agents.golden.json");

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-shadow-"));
	fs.mkdirSync(path.join(root, "work"), { recursive: true });
	vi.stubEnv("OCTOCODE_OFFLINE", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

/** Every bundled agent as a launch sees it: the profile (prompt bytes included), its tool list, skills and MCP. */
function bundledView() {
	const profiles = loadProfiles(path.join(root, "work"), root, false, {
		...process.env,
		OCTOCODE_HOME: path.join(root, "home"),
	});
	const view: Record<string, unknown> = {};
	for (const profile of [...profiles.values()].sort((a, b) => a.name.localeCompare(b.name))) {
		const { hash: _hash, source: _source, ...rest } = profile;
		view[profile.name] = {
			profile: rest,
			tools: profileTools(profile),
			catalog: childCatalog(profile),
			defer: childMcpDefer(profile),
		};
	}
	view[GENERAL_PROFILE] = {
		tools: profileTools(undefined),
		catalog: childCatalog(undefined),
		defer: childMcpDefer(undefined),
		servers: generalServers(),
	};
	const resolved = resolveAgents({
		cwd: path.join(root, "work"),
		agentDir: path.join(root, "agent"),
		home: root,
		projectTrusted: false,
		settings: SettingsManager.inMemory(),
	});
	view.resolved = resolved
		.filter((agent) => agent.id !== "main")
		.map((agent) => ({
			id: agent.id,
			model: agent.model,
			execution: agent.execution,
			tools: agent.tools.map((tool) => tool.name),
			skills: { listed: agent.skills.listed, preload: agent.skills.preload },
			mcp: { servers: agent.mcp.servers, deferRoles: agent.mcp.deferRoles },
			readOnly: agent.readOnly,
		}));
	return view;
}

describe("bundled agents resolve as they did before the document became the source", () => {
	it("matches the recorded view byte for byte, prompt text included", () => {
		const view = JSON.parse(JSON.stringify(bundledView()));
		if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(GOLDEN, `${JSON.stringify(view, null, "\t")}\n`);
		expect(view).toEqual(JSON.parse(fs.readFileSync(GOLDEN, "utf8")));
	});
});
