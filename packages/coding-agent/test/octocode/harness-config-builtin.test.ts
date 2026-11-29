import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentEnabled, builtinHarness, parseHarnessDocument } from "../../src/octocode/shared/harness-document.ts";
import { captureSkillResourceSnapshot, withoutCoordinatorSkills } from "../../src/core/skill-resource-snapshot.ts";
import type { Skill } from "../../src/core/skills.ts";
import { SkillBatch } from "../../src/octocode/skill/batch.ts";
import { SkillCatalog } from "../../src/octocode/skill/catalog.ts";
import {
	CORE_TOOLS,
	DEFAULT_CHILD_TOOLS,
	LEAN_FLOOR,
	MCP_ACCESS_TOOLS,
	SHELL_TOOLS,
} from "../../src/octocode/subagents/core-tools.ts";
import { GENERAL_CATALOG, GENERAL_MCP_DEFER } from "../../src/octocode/subagents/general-defaults.ts";
import { loadProfiles, profileTools } from "../../src/octocode/subagents/profiles.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("built-in harness document", () => {
	it("is the one source of the named tool sets and general defaults", () => {
		const doc = builtinHarness();
		expect(CORE_TOOLS).toEqual(doc.toolSets.core);
		expect(SHELL_TOOLS).toEqual(doc.toolSets.shell);
		expect(LEAN_FLOOR).toEqual(doc.toolSets.leanFloor);
		expect(DEFAULT_CHILD_TOOLS).toEqual(doc.toolSets.defaultChild);
		expect(MCP_ACCESS_TOOLS).toEqual(doc.toolSets.mcpAccess);
		expect(GENERAL_CATALOG).toEqual(doc.general.catalog);
		expect(GENERAL_MCP_DEFER).toEqual(doc.general.mcpDefer);
	});

	it("refuses a malformed document loudly, naming the bad path", () => {
		const good = builtinHarness();
		expect(() => parseHarnessDocument({ ...good, version: 2 }, "test")).toThrow(
			/Invalid harness configuration \(test\): \/version/,
		);
		expect(() => parseHarnessDocument({ ...good, toolSets: { ...good.toolSets, core: "file" } }, "test")).toThrow(
			/toolSets\/core/,
		);
		expect(() => parseHarnessDocument({ ...good, extra: true }, "test")).toThrow(/Invalid harness configuration/);
		expect(() => parseHarnessDocument(null, "test")).toThrow(/Invalid harness configuration/);
	});

	it("enables every agent unless the document disables it", () => {
		const good = builtinHarness();
		expect(agentEnabled("reviewer", good)).toBe(true);
		const off = parseHarnessDocument({ ...good, agents: { reviewer: { enabled: false }, browser: {} } }, "test");
		expect(agentEnabled("reviewer", off)).toBe(false);
		expect(agentEnabled("browser", off)).toBe(true);
		expect(agentEnabled("toString", off)).toBe(true);
	});
});

describe("read-only roles and the browser (B312, B313)", () => {
	const profiles = () => loadProfiles(fs.mkdtempSync(path.join(os.tmpdir(), "harness-ro-")), os.tmpdir(), false, {});

	it("keeps `file` for read-only roles, which the docs justify with reports and scratch evidence", () => {
		const loaded = profiles();
		const readOnly = [...loaded.values()].filter((profile) => profile.readOnly).map((profile) => profile.name);
		expect(readOnly).toEqual(expect.arrayContaining(["reviewer", "researcher", "browser"]));
		for (const name of readOnly)
			expect(
				profileTools(loaded.get(name))
					.split(",")
					.map((entry) => entry.replace(/^\+/, "")),
			).toContain("file");
		const docs = fs.readFileSync(path.join(import.meta.dirname, "../../docs/subagents.md"), "utf8");
		expect(docs).toMatch(/readOnly: true.*keeps `file` for its own reports and scratch evidence/s);
	});

	it("gives the browser `skill` in its allowlist; it declares none because its catalog is empty", () => {
		const browser = profiles().get("browser")!;
		expect(profileTools(browser).split(",")).toContain("skill");
		expect(browser.catalog).toEqual([]);
		const docs = fs.readFileSync(path.join(import.meta.dirname, "../../docs/subagents.md"), "utf8");
		expect(docs).toMatch(/`browser` keeps `skill` in its allowlist/);
	});
});

describe("coordinator-only skills for a child", () => {
	const make = (name: string, audience?: "coordinator"): Skill => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coord-skill-")));
		roots.push(root);
		const filePath = path.join(root, "SKILL.md");
		fs.writeFileSync(filePath, `---\nname: ${name}\ndescription: fixture\n---\nbody`);
		return {
			name,
			description: "fixture",
			filePath,
			baseDir: root,
			sourceInfo: { path: filePath, source: "test", scope: "user", origin: "top-level" },
			disableModelInvocation: false,
			...(audience ? { audience } : {}),
		};
	};
	const snapshot = () => {
		const plain = make("plain");
		const coord = make("coord", "coordinator");
		return captureSkillResourceSnapshot({
			skills: [plain, coord],
			explicitSkills: [
				{ skill: coord, name: "coord", canonicalPath: coord.filePath, discoveryPath: coord.filePath },
				{ skill: plain, name: "plain", canonicalPath: plain.filePath, discoveryPath: plain.filePath },
			],
			diagnostics: [],
		});
	};

	it("refuses to load one by name in a subagent's skill tool, with its own reason, while the coordinator loads it", () => {
		const session = { id: "s", cwd: process.cwd() };
		const child = SkillBatch.run(new SkillCatalog(snapshot, { subagent: true }), ["coord", "plain"], session);
		expect(child.loaded.map((entry) => entry.details.name)).toEqual(["plain"]);
		expect(child.refused).toHaveLength(1);
		expect(child.refused[0]).toMatchObject({ request: "coord", reason: "coordinator" });
		expect(child.refused[0].message).toMatch(/coordinator only/);
		const main = SkillBatch.run(new SkillCatalog(snapshot), ["coord"], session);
		expect(main.loaded).toHaveLength(1);
	});

	it("filters them from a snapshot carried into a child (start, resume, restored handoff)", () => {
		const filtered = withoutCoordinatorSkills(snapshot());
		expect(filtered.resources.map((resource) => resource.skill.name)).toEqual(["plain"]);
		expect(filtered.explicitSkills.map((entry) => [entry.name, entry.resource])).toEqual([["plain", 0]]);
		const clean = captureSkillResourceSnapshot({ skills: [make("only")], explicitSkills: [], diagnostics: [] });
		expect(withoutCoordinatorSkills(clean)).toBe(clean);
	});
});
