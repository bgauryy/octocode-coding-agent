import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResolvedAgentSpecSchema } from "@octocodeai/octocode-contracts/config";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfiguration } from "../../src/configuration/index.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { resolveAgents } from "../../src/octocode/harness-agents/resolve.ts";
import { generalCatalog, generalMcpDefer } from "../../src/octocode/subagents/general-defaults.ts";

let root: string;
const ctx = () => ({
	cwd: path.join(root, "work"),
	agentDir: path.join(root, "agent"),
	home: root,
	projectTrusted: false,
	settings: SettingsManager.inMemory(),
});

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-resolve-"));
	fs.mkdirSync(path.join(root, "work"), { recursive: true });
	vi.stubEnv("OCTOCODE_OFFLINE", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("resolveAgents", () => {
	it("is deterministic and schema-valid", () => {
		const first = resolveAgents(ctx());
		expect(resolveAgents(ctx())).toEqual(first);
		for (const agent of first) expect(Value.Check(ResolvedAgentSpecSchema, agent)).toBe(true);
		expect(first.map((agent) => agent.id).slice(0, 2)).toEqual(["main", "general"]);
		const names = first.slice(2).map((agent) => agent.id);
		expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
		expect(names).toContain("reviewer");
		// Children never depend on a live session; only main's tools (provenance "session") do.
		const live = resolveAgents({ ...ctx(), live: { toolNames: () => ["bash", "file"] } });
		expect(live.slice(1)).toEqual(first.slice(1));
		expect(live[0].tools.map((tool) => tool.name)).toEqual(["bash", "file"]);
	});

	it("makes main the only coordinator, even when a profile is named main", () => {
		const dir = path.join(root, "work", ".octocode", "agents");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "main.md"), "---\nname: main\ndescription: impostor\n---\nbody\n");
		const agents = resolveAgents({ ...ctx(), projectTrusted: true });
		expect(agents.filter((agent) => agent.execution === "coordinator").map((agent) => agent.id)).toEqual(["main"]);
		expect(agents.filter((agent) => agent.id === "main")).toHaveLength(1);
		expect(agents.find((agent) => agent.id === "main")?.description).not.toBe("impostor");
	});

	it("reports coordinator-only skills as excluded for children and lists them for main", () => {
		const agents = resolveAgents(ctx());
		const general = agents.find((agent) => agent.id === "general")!;
		const main = agents.find((agent) => agent.id === "main")!;
		expect(main.skills.listed).toContain("octocode-backlog");
		const dir = path.join(root, "work", ".octocode", "agents");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "scribe.md"),
			"---\nname: scribe\ndescription: d\ncatalog: octocode-backlog, octocode-clasify\nskills: octocode-memory\n---\nbody\n",
		);
		const scribe = resolveAgents({ ...ctx(), projectTrusted: true }).find((agent) => agent.id === "scribe")!;
		expect(scribe.skills.listed).toEqual(["octocode-clasify"]);
		expect(scribe.skills.preload).toEqual([]);
		expect(scribe.skills.excludedCoordinatorOnly).toEqual(["octocode-backlog", "octocode-memory"]);
		expect(general.skills.excludedCoordinatorOnly).toEqual([]);
	});

	it("shows the reviewer read-only with its catalog, and general with the general defaults", () => {
		const agents = resolveAgents(ctx());
		const reviewer = agents.find((agent) => agent.id === "reviewer")!;
		expect(reviewer.readOnly).toBe(true);
		expect(reviewer.source).toBe("built-in");
		expect(reviewer.tools.find((tool) => tool.name === "file")?.provenance).toContain("CORE_TOOLS");
		const general = agents.find((agent) => agent.id === "general")!;
		expect(general.skills.listed).toEqual([...generalCatalog()].sort((a, b) => a.localeCompare(b)));
		expect(general.mcp.deferRoles).toEqual([...generalMcpDefer()]);
		expect(general.execution).toBe("specialist");
	});

	it("names where each agent's skills and MCP servers come from", () => {
		const agents = resolveAgents(ctx());
		const general = agents.find((agent) => agent.id === "general")!;
		expect(general.skills.listedFrom).toBe("harness document general.catalog");
		expect(general.mcp).toMatchObject({
			serversFrom: "harness document agents.general",
			deferFrom: "harness document general.mcpDefer",
		});
		const reviewer = agents.find((agent) => agent.id === "reviewer")!;
		expect(reviewer.skills).toMatchObject({ listedFrom: "profile catalog", preloadFrom: "none" });
		expect(reviewer.mcp.serversFrom).toBe("profile mcpServers");
		const lean = agents.find((agent) => agent.id === "lean")!;
		expect(lean.mcp).toMatchObject({ servers: [], serversFrom: "lean: none" });
		expect(agents[0].skills.listedFrom).toBe("session");
	});

	it("lists agents through the catalog and writes only the agent switch to the scoped document", async () => {
		const catalog = createConfiguration(ctx());
		const listed = await catalog.list({ kinds: ["agent"] });
		expect(listed.map((entry) => entry.id)).toContain("agent:reviewer");
		expect((await catalog.apply({ verb: "disable", id: "agent:main" })).status).toBe("refused");
		expect((await catalog.apply({ verb: "disable", id: "agent:nobody" })).status).toBe("refused");
		expect((await catalog.get("agent:main"))?.locked).toBeTruthy();
		expect((await catalog.apply({ verb: "enable", id: "agent:reviewer" })).status).toBe("applied");
		expect((await catalog.get("agent:reviewer"))?.setBy).toBe("default");
		const dir = path.join(root, "work", ".octocode", "agents");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "auditor.md"), "---\nname: auditor\ndescription: audits\n---\nbody\n");
		const trusted = createConfiguration({ ...ctx(), projectTrusted: true });
		expect((await trusted.get("agent:auditor"))?.setBy).toBe("project");
	});
});
