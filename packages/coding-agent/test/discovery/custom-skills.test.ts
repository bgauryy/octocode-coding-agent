import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configDiscovery, discoveryInput } from "../../src/core/discovery/service.ts";
import { approveFixtureSkillFiles } from "../octocode/guard-helpers.ts";
import { createLoader, createSandbox, type Sandbox, skillFile } from "./fixtures.ts";

let sandbox: Sandbox;
beforeEach(() => {
	sandbox = createSandbox();
	vi.stubEnv("OCTOCODE_EXTRA_SKILLS", "1");
	vi.stubEnv("OCTOCODE_SUBAGENT", "");
});
afterEach(() => sandbox.cleanup());

const shared = () => join(sandbox.home, ".octocode", "skills");
const discover = (agentDir = sandbox.agentDir) =>
	configDiscovery.discover(
		"skill",
		discoveryInput({ cwd: sandbox.cwd, agentDir, home: sandbox.home, projectTrusted: true }),
	);

describe("custom skills in the shared Octocode folder", () => {
	it("lists shared skills beside legacy skills and preserves existing name precedence", () => {
		const legacy = skillFile(join(sandbox.agentDir, "skills"), "existing");
		const custom = skillFile(shared(), "custom");
		const collision = skillFile(shared(), "existing");
		const items = discover();
		expect(items.filter((item) => item.loaded).map((item) => item.provenance.path)).toEqual([legacy, custom]);
		expect(items.find((item) => item.provenance.path === custom)?.provenance).toMatchObject({
			vendor: "octocode",
			scope: "global",
			baseDir: join(sandbox.home, ".octocode"),
		});
		expect(items.find((item) => item.provenance.path === collision)).toMatchObject({
			loaded: false,
			provenance: { shadowedBy: { path: legacy } },
		});
	});

	it("keeps the legacy home available with an explicit agent directory", () => {
		const selected = join(sandbox.home, "selected-agent");
		const explicit = skillFile(join(selected, "skills"), "explicit");
		const legacy = skillFile(join(sandbox.agentDir, "skills"), "legacy");
		const custom = skillFile(shared(), "custom");
		expect(discover(selected).map((item) => item.provenance.path)).toEqual([explicit, legacy, custom]);
	});

	it("honors an explicit Octocode home without reading the default shared or legacy folders", () => {
		skillFile(shared(), "outside");
		skillFile(join(sandbox.agentDir, "skills"), "legacy");
		const selected = join(sandbox.home, "selected-home");
		const custom = skillFile(join(selected, "skills"), "custom");
		vi.stubEnv("OCTOCODE_HOME", selected);
		expect(discover(selected).map((item) => item.provenance.path)).toEqual([custom]);
	});

	it.each([
		["OCTOCODE_EXTRA_SKILLS", "0"],
		["OCTOCODE_SUBAGENT", "1"],
	])("does not discover extra shared skills with %s=%s", (name, value) => {
		skillFile(shared(), "custom");
		vi.stubEnv(name, value);
		expect(discover()).toEqual([]);
	});

	it("reloads additions, edits and removals without bypassing content approval", async () => {
		const loader = createLoader(sandbox, false);
		await loader.reload();
		expect(loader.getSkills().skills).toEqual([]);
		const filePath = skillFile(shared(), "custom", { description: "Initial description" });
		const approve = () => approveFixtureSkillFiles([{ name: "custom", filePath, category: "global" }], sandbox.cwd);
		await loader.reload();
		expect(loader.getSkills().skills).toEqual([]);
		approve();
		await loader.reload();
		expect(loader.getSkills().skills).toMatchObject([{ filePath, description: "Initial description" }]);
		skillFile(shared(), "custom", { description: "Updated description" });
		await loader.reload();
		expect(loader.getSkills().skills).toEqual([]);
		approve();
		await loader.reload();
		expect(loader.getSkills().skills).toMatchObject([{ filePath, description: "Updated description" }]);
		rmSync(dirname(filePath), { recursive: true });
		await loader.reload();
		expect(loader.getSkills().skills).toEqual([]);
	});
});
