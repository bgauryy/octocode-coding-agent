import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resourcesAdapter } from "../../src/configuration/adapters/resources.ts";
import { expandPromptTemplate } from "../../src/core/prompt-templates.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { nativeFeatureSet } from "../helpers/native-features.ts";

describe("prompt templates the application ships", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "native-templates-"));
		cwd = path.join(root, "project");
		agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		vi.stubEnv("HOME", root);
		vi.stubEnv("OCTOCODE_OFFLINE", "1");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(root, { recursive: true, force: true });
	});

	const load = async (options: { noPromptTemplates?: boolean } = {}) => {
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
			nativeFeatures: nativeFeatureSet(),
			disabledFeatures: ["mcp"],
			...options,
		});
		await loader.reload();
		return loader.getPrompts();
	};
	const templates = async (options?: { noPromptTemplates?: boolean }) => (await load(options)).prompts;

	const named = (prompts: readonly { name: string }[]) => prompts.filter(({ name }) => name === "verify-change");

	it("expands /verify-change with its scope, or with the latest change", async () => {
		const prompts = await templates();
		expect(expandPromptTemplate("/verify-change the export button", prompts)).toContain("the export button");
		expect(expandPromptTemplate("/verify-change", prompts)).toContain("the change you just made");
	});

	it("lets a user template of the same name win, without a collision warning", async () => {
		fs.mkdirSync(path.join(agentDir, "prompts"));
		fs.writeFileSync(path.join(agentDir, "prompts", "verify-change.md"), "---\ndescription: mine\n---\nMY VERIFY\n");
		const { prompts, diagnostics } = await load();
		expect(expandPromptTemplate("/verify-change", prompts)).toContain("MY VERIFY");
		expect(diagnostics).toEqual([]);
	});

	it("still warns when two templates of the user share a name", async () => {
		for (const dir of ["a", "b"]) {
			fs.mkdirSync(path.join(agentDir, dir));
			fs.writeFileSync(path.join(agentDir, dir, "mine.md"), "---\ndescription: mine\n---\nMINE\n");
		}
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ prompts: [path.join(agentDir, "a"), path.join(agentDir, "b")] }),
		);
		expect((await load()).diagnostics.map(({ type }) => type)).toEqual(["collision"]);
	});

	it("loads none with --no-prompt-templates", async () => {
		expect(named(await templates({ noPromptTemplates: true }))).toEqual([]);
	});

	it("switches off and on through the settings command", async () => {
		const apply = (verb: "enable" | "disable") => {
			const settings = SettingsManager.create(cwd, agentDir);
			return resourcesAdapter.apply(
				{ verb, id: "prompt:verify-change", scope: "global" },
				{ cwd, agentDir, settings, projectTrusted: false, home: root },
			);
		};
		expect(await apply("disable")).toMatchObject({ status: "applied" });
		expect(named(await templates())).toEqual([]);
		expect(await apply("enable")).toMatchObject({ status: "applied" });
		expect(named(await templates())).toHaveLength(1);
	});
});
