import "../mcp-host.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serverGeneratedDir } from "../../../mcp/src/compact/store.ts";
import { getAgentDir, getNativeSkillsDir } from "../../src/config.ts";
import type { FeatureSetup } from "../../src/core/features/index.ts";
import type { Skill } from "../../src/core/skills.ts";
import { skillListingBudgetChars } from "../../src/core/skills/listing-budget.ts";
import { SKILL_SUMMARY_CHARS } from "../../src/core/skills/summary.ts";
import { runContextCommand } from "../../src/octocode/context-optimization/command.ts";
import { registerSkillDescriptions } from "../../src/octocode/context-optimization/skills.ts";
import {
	applySkillOverrides,
	checkSkillOverrides,
	effectiveDescription,
	parseSkillOverrides,
	readSkillsStore,
	syncSkills,
	writeSkillsStore,
} from "../../src/octocode/context-optimization/skills-store.ts";
import { USAGE_FILE_NAME } from "@octocodeai/octocode-common/usage-counts";
import { SkillUseRecorder, skillUsage } from "@octocodeai/octocode-common/usage-skills";
import { contextOptimizationDirs } from "../../src/octocode/shared/home.ts";
import { SkillCatalog } from "../../src/octocode/skill/catalog.ts";

const skill = (name: string, description: string, filePath: string, extra: Partial<Skill> = {}): Skill =>
	({
		name,
		description,
		filePath,
		baseDir: path.dirname(filePath),
		disableModelInvocation: false,
		...extra,
	}) as Skill;

describe("context optimization", () => {
	let root: string;
	let agentDir: string;
	let project: string;
	let userDir: string;
	let projectDir: string;
	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "context-optimization-")));
		agentDir = path.join(root, "agent");
		project = path.join(root, "repo");
		fs.mkdirSync(path.join(project, ".git"), { recursive: true });
		const dirs = contextOptimizationDirs(project, agentDir);
		userDir = dirs.user;
		projectDir = dirs.project?.dir ?? "";
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it("keeps optimized files in the agent directory: user-level, and per project", () => {
		expect(userDir).toBe(path.join(agentDir, "context-optimization"));
		expect(projectDir).toMatch(new RegExp(`^${path.join(userDir, "projects", "repo-")}[0-9a-f]{12}$`));
		expect(contextOptimizationDirs(path.join(project, "sub"), agentDir).project?.dir).toBe(projectDir);
		const other = path.join(root, "other");
		fs.mkdirSync(path.join(other, ".git"), { recursive: true });
		expect(contextOptimizationDirs(other, agentDir).project?.dir).not.toBe(projectDir);
		expect(contextOptimizationDirs(undefined, agentDir)).toEqual({ user: userDir });
	});

	describe("skills store", () => {
		it("keeps a rewrite only for the source it was written for", () => {
			const first = syncSkills(readSkillsStore(userDir), [{ name: "a", description: "Old", file: "/a" }]);
			expect(first.changed).toEqual(["a"]);
			const optimized = applySkillOverrides(first.store, { a: "Short" }, "model-x");
			expect(effectiveDescription([optimized], "a", "Old")).toBe("Short");
			expect(optimized.skills.a?.optimizedBy?.model).toBe("model-x");
			expect(syncSkills(optimized, [{ name: "a", description: "Old", file: "/a" }])).toMatchObject({
				changed: [],
				dirty: false,
			});
			const edited = syncSkills(optimized, [{ name: "a", description: "New", file: "/a" }]);
			expect(edited.changed).toEqual(["a"]);
			expect(effectiveDescription([edited.store], "a", "New")).toBe("New");
			// A stale rewrite never reaches a changed source, even before a session records it.
			expect(effectiveDescription([optimized], "a", "New")).toBe("New");
		});

		it("reads the first store whose rewrite matches", () => {
			const store = (description: string) =>
				applySkillOverrides(syncSkills(readSkillsStore(userDir), [{ name: "a", description: "A", file: "/a" }]).store, {
					a: description,
				});
			expect(effectiveDescription([store("project"), store("user")], "a", "A")).toBe("project");
			const stale = applySkillOverrides(
				syncSkills(readSkillsStore(userDir), [{ name: "a", description: "Other", file: "/a" }]).store,
				{ a: "stale" },
			);
			expect(effectiveDescription([stale, store("user")], "a", "A")).toBe("user");
		});

		it("follows a moved file and writes a view of what agents read", () => {
			const store = syncSkills(readSkillsStore(userDir), [{ name: "a", description: "A", file: "/one" }]).store;
			const moved = syncSkills(store, [{ name: "a", description: "A", file: "/two" }]);
			expect(moved).toMatchObject({ changed: [], dirty: true });
			const written = applySkillOverrides(
				syncSkills(moved.store, [{ name: "b", description: "B source", file: "/b" }]).store,
				{ a: "A short" },
			);
			writeSkillsStore(userDir, written);
			expect(readSkillsStore(userDir)).toEqual(written);
			expect(fs.readFileSync(path.join(userDir, "skills.txt"), "utf8")).toBe("a\nA short\n\nb (source)\nB source\n");
			fs.writeFileSync(path.join(userDir, "skills.json"), "{");
			expect(readSkillsStore(userDir)).toEqual({ version: 1, skills: {} });
		});

		it("validates rewrites", () => {
			expect(parseSkillOverrides({ skill: {} })).toEqual({ error: "unknown overrides key: skill" });
			expect(parseSkillOverrides({ skills: { a: 1 } })).toEqual({
				error: '"skills" must map skill names to descriptions',
			});
			const store = syncSkills(readSkillsStore(userDir), [{ name: "a", description: "A", file: "/a" }]).store;
			expect(
				checkSkillOverrides(store, { a: "x".repeat(SKILL_SUMMARY_CHARS + 1), missing: "y", empty: " " }).map(
					(problem) => problem.split(":")[0],
				),
			).toEqual(["a", "missing", "empty"]);
			expect(checkSkillOverrides(store, { a: "One.\n\nTwo." })).toEqual(["a: write one paragraph"]);
			expect(checkSkillOverrides(store, { a: "x".repeat(SKILL_SUMMARY_CHARS) })).toEqual([]);
			expect(checkSkillOverrides(store, { a: "Fine." })).toEqual([]);
		});
	});

	describe("the skills listing agents read", () => {
		type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
		const userSkill = () => skill("global", "Global source", path.join(root, "home-skills", "global", "SKILL.md"));
		const projectSkill = () => skill("local", "Local source", path.join(project, ".octocode", "skills", "local.md"));
		// The catalog the `skill` tool reads: its listing carries the descriptions the hook chose.
		const catalogOf = (current: () => Skill[]) =>
			new SkillCatalog(
				() =>
					({
						version: 1,
						explicitSkills: [],
						resources: current().map((skill) => ({ skill, canonicalPath: skill.filePath, visible: true })),
					}) as never,
			);
		const register = (isSubagent: boolean, cwd = project) => {
			const handlers = new Map<string, Handler>();
			let current: Skill[] = [];
			const catalog = catalogOf(() => current);
			registerSkillDescriptions(
				{ bus: { on: (event: string, handler: Handler) => handlers.set(event, handler) } } as unknown as FeatureSetup,
				catalog,
				{ isSubagent, agentDir: () => agentDir },
			);
			const notices: string[] = [];
			const session = { id: "session-1" };
			const ctx = {
				cwd,
				hasUI: true,
				ui: { notify: (text: string) => notices.push(text) },
				sessionManager: { getSessionId: () => session.id },
			};
			const prompt = async (skills: Skill[]) => {
				current = skills;
				catalog.refresh({ allowStale: false });
				await handlers.get("before_agent_start")?.({}, ctx);
				return catalog.listing().entries.map((entry) => entry.description);
			};
			const start = () => handlers.get("session_start")?.({ type: "session_start", reason: "reload" }, ctx);
			return { prompt, start, notices, session, listing: () => catalog.listing() };
		};

		it("records each skill in its scope, once, and shows rewrites from the next start", async () => {
			const main = register(false);
			const hidden = skill("hidden", "H", "/h/SKILL.md", { disableModelInvocation: true });
			const skills = [userSkill(), projectSkill(), hidden];
			expect(await main.prompt(skills)).toEqual(["Global source", "Local source"]);
			// Contract: a skill's own description is never flagged for rewriting (user decision, 2026-11-04).
			expect(main.notices).toEqual([]);
			expect(Object.keys(readSkillsStore(userDir).skills)).toEqual(["global"]);
			expect(Object.keys(readSkillsStore(projectDir).skills)).toEqual(["local"]);

			writeSkillsStore(userDir, applySkillOverrides(readSkillsStore(userDir), { global: "Global short" }));
			writeSkillsStore(projectDir, applySkillOverrides(readSkillsStore(projectDir), { local: "Local short" }));
			// The running session keeps the text it started with, so its cached tool declaration does not change.
			expect(await main.prompt(skills)).toEqual(["Global source", "Local source"]);
			await main.start();
			expect(await main.prompt(skills)).toEqual(["Global short", "Local short"]);
			expect(main.notices).toEqual([]);
		});

		it("counts a session that lists a skill once, however many turns it takes", async () => {
			const main = register(false);
			const skills = [userSkill(), projectSkill()];
			const listed = (file: string) => skillUsage(path.join(getAgentDir(), USAGE_FILE_NAME)).get(file)?.listed ?? 0;
			await main.prompt(skills);
			await main.prompt(skills);
			expect(skills.map((each) => listed(each.filePath))).toEqual([1, 1]);
			main.session.id = "session-2";
			await main.prompt(skills);
			expect(skills.map((each) => listed(each.filePath))).toEqual([2, 2]);
		});

		it("keeps bundled skills user-level", async () => {
			const bundled = skill("bundled", "Bundled source", path.join(getNativeSkillsDir(), "bundled", "SKILL.md"));
			const inRepo = contextOptimizationDirs(getNativeSkillsDir(), agentDir);
			await register(false, getNativeSkillsDir()).prompt([bundled]);
			expect(Object.keys(readSkillsStore(userDir).skills)).toEqual(["bundled"]);
			if (inRepo.project) expect(readSkillsStore(inRepo.project.dir).skills).toEqual({});
		});

		it("shares user-level rewrites with every project but keeps project ones in their project", async () => {
			await register(false).prompt([userSkill(), projectSkill()]);
			writeSkillsStore(userDir, applySkillOverrides(readSkillsStore(userDir), { global: "Global short" }));
			writeSkillsStore(projectDir, applySkillOverrides(readSkillsStore(projectDir), { local: "Local short" }));
			const other = path.join(root, "other");
			fs.mkdirSync(path.join(other, ".git"), { recursive: true });
			const elsewhere = register(false, other);
			const sameName = skill("local", "Local source", path.join(other, ".octocode", "skills", "local.md"));
			expect(await elsewhere.prompt([userSkill(), sameName])).toEqual(["Global short", "Local source"]);
			expect(readSkillsStore(projectDir).skills.local?.description).toBe("Local short");
		});

		it("puts the optimized descriptions into the listing the skill tool declares", async () => {
			const main = register(false);
			await main.prompt([userSkill(), projectSkill()]);
			writeSkillsStore(projectDir, applySkillOverrides(readSkillsStore(projectDir), { local: "Load for local work." }));
			await main.start();
			const child = register(true);
			await child.prompt([userSkill(), projectSkill()]);
			const text = child.listing().render();
			expect(text).toContain(`${projectSkill().filePath}: Load for local work.`);
			expect(text).toContain(`${userSkill().filePath}: Global source`);
			expect(text).not.toContain("Local source");
		});

		it("lets a subagent read both stores without writing them", async () => {
			await register(false).prompt([userSkill(), projectSkill()]);
			writeSkillsStore(projectDir, applySkillOverrides(readSkillsStore(projectDir), { local: "Local short" }));
			const child = register(true);
			const extra = skill("new", "N", "/n/SKILL.md");
			expect(await child.prompt([userSkill(), projectSkill(), extra])).toEqual(["Global source", "Local short", "N"]);
			expect(child.notices).toEqual([]);
			expect(Object.keys(readSkillsStore(userDir).skills)).toEqual(["global"]);
		});
	});

	describe("octocode context", () => {
		const run = async (...args: string[]) => {
			const out: string[] = [];
			const err: string[] = [];
			const code = await runContextCommand(args, {
				agentDir,
				cwd: project,
				log: (line) => out.push(line),
				error: (line) => err.push(line),
			});
			return { code, out: out.join("\n"), err: err.join("\n") };
		};

		it("checks, applies each rewrite in its scope, and lists both scopes", async () => {
			writeSkillsStore(
				userDir,
				syncSkills(readSkillsStore(userDir), [{ name: "a", description: "A long source", file: "/a" }]).store,
			);
			writeSkillsStore(
				projectDir,
				syncSkills(readSkillsStore(projectDir), [{ name: "p", description: "P source", file: "/p" }]).store,
			);
			const file = path.join(root, "overrides.json");
			fs.writeFileSync(file, JSON.stringify({ skills: { a: "A", missing: "M" } }));
			expect(await run("check", "--overrides", file)).toMatchObject({ code: 1 });
			expect((await run("apply", "--overrides", file)).code).toBe(1);
			expect(readSkillsStore(userDir).skills.a?.description).toBeUndefined();

			fs.writeFileSync(file, JSON.stringify({ skills: { a: "A", p: "P" } }));
			expect(await run("check", "--overrides", file)).toMatchObject({ code: 0 });
			expect((await run("apply", "--overrides", file, "--optimized-by", "m")).code).toBe(0);
			expect(readSkillsStore(userDir).skills.a).toMatchObject({ description: "A", optimizedBy: { model: "m" } });
			expect(readSkillsStore(projectDir).skills.p).toMatchObject({ description: "P" });
			expect(readSkillsStore(userDir).skills.p).toBeUndefined();

			const listed = await run("list");
			expect(listed.out).toContain("Skills: 2/2 optimized");
			expect(listed.out).toContain(`Project: ${projectDir}`);
			expect(listed.out).toContain("skill a  optimized  13 → 1");
			const json = JSON.parse((await run("list", "--json")).out) as { scopes: Array<{ scope: string }> };
			expect(json.scopes.map((scope) => scope.scope)).toEqual(["project", "user"]);
		});

		it("marks records whose skill file no longer exists as stale, and keeps the store", async () => {
			const live = path.join(root, "live", "SKILL.md");
			fs.mkdirSync(path.dirname(live), { recursive: true });
			fs.writeFileSync(live, "x");
			writeSkillsStore(
				userDir,
				syncSkills(readSkillsStore(userDir), [
					{ name: "live", description: "Live source", file: live },
					{ name: "gone", description: "Gone source", file: path.join(root, "gone", "SKILL.md") },
				]).store,
			);
			const listed = await run("list");
			expect(listed.out).toMatch(/skill gone .*stale/);
			expect(listed.out).not.toMatch(/skill live .*stale/);
			const json = JSON.parse((await run("list", "--json")).out) as {
				scopes: Array<{ skills: Array<{ name: string; stale: boolean }> }>;
			};
			expect(json.scopes.flatMap((scope) => scope.skills.map((row) => [row.name, row.stale]))).toEqual([
				["gone", true],
				["live", false],
			]);
			expect(Object.keys(readSkillsStore(userDir).skills).sort()).toEqual(["gone", "live"]);
		});

		it("shows loads per skill and marks unused only after 20 sessions listed it and none loaded it", async () => {
			const files = ["cold", "young", "used", "never"].map((name) => {
				const file = path.join(root, name, "SKILL.md");
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, "x");
				return { name, description: `${name} source`, file };
			});
			writeSkillsStore(userDir, syncSkills(readSkillsStore(userDir), files).store);
			const recorder = new SkillUseRecorder(() => path.join(agentDir, USAGE_FILE_NAME));
			const [cold, young, used] = files.map((entry) => entry.file);
			for (let i = 0; i < 20; i++) recorder.record("listed", `s${i}`, [cold, used]);
			for (let i = 0; i < 19; i++) recorder.record("listed", `y${i}`, [young]);
			recorder.record("loaded", "s0", [used]);
			recorder.record("loaded", "s1", [used]);
			const text = (await run("list")).out;
			expect(text).toMatch(/skill cold .*0 loads {2}unused/);
			expect(text).toMatch(/skill young .*0 loads$/m);
			expect(text).toMatch(/skill never .*0 loads$/m);
			expect(text).toMatch(/skill used .*2 loads$/m);
			const json = JSON.parse((await run("list", "--json")).out) as {
				scopes: Array<{ skills: Array<{ name: string; loads: number; listed: number; unused: boolean }> }>;
			};
			expect(
				json.scopes.flatMap((scope) => scope.skills.map((row) => [row.name, row.loads, row.listed, row.unused])),
			).toEqual([
				["cold", 0, 20, true],
				["never", 0, 0, false],
				["used", 2, 20, false],
				["young", 0, 19, false],
			]);
		});

		it("lists skills when the usage file is malformed", async () => {
			writeSkillsStore(
				userDir,
				syncSkills(readSkillsStore(userDir), [{ name: "a", description: "A", file: "/a" }]).store,
			);
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(path.join(agentDir, USAGE_FILE_NAME), "{ nope");
			expect((await run("list")).out).toContain("skill a  source  1 → 1  0 loads");
		});

		it("check warns when the context files pass 1% of the window, and cuts nothing", async () => {
			writeSkillsStore(
				userDir,
				syncSkills(readSkillsStore(userDir), [{ name: "a", description: "A long source", file: "/a" }]).store,
			);
			const file = path.join(root, "overrides.json");
			fs.writeFileSync(file, JSON.stringify({ skills: { a: "A" } }));
			const quiet = await run("check", "--overrides", file);
			expect(quiet.code).toBe(0);
			expect(quiet.out).not.toContain("Context files too long");
			expect(quiet.out).toContain("0 problems.");

			const agents = "rule\n".repeat(2_000);
			fs.writeFileSync(path.join(project, "AGENTS.md"), agents);
			const loud = await run("check", "--overrides", file);
			expect(loud.code).toBe(0);
			expect(loud.out).toContain(
				`Warning: Context files too long: ${agents.length} chars, budget ${skillListingBudgetChars()}`,
			);
			expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe(agents);
		});

		it("explains an empty store and an unknown command", async () => {
			expect((await run("list")).out).toContain("No skills recorded yet");
			expect(await run("nope")).toMatchObject({ code: 1 });
			expect(await run("check")).toMatchObject({ code: 1 });
		});
	});

	describe("MCP files", () => {
		it("keeps a workspace server's file in its project", () => {
			expect(serverGeneratedDir(agentDir, project, "project")).toBe(path.join(projectDir, "mcp"));
			for (const scope of ["global", "default", "feature", undefined])
				expect(serverGeneratedDir(agentDir, project, scope)).toBe(path.join(userDir, "mcp"));
		});
	});
});
