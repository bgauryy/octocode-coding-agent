import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPromptTemplates } from "../src/core/prompt-templates.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";

describe("workspace flow audit & fix prompt templates", () => {
	it("loads check-flows, fix-flows, optimize-flow, and audit-feature cleanly with no builtin collisions", () => {
		const repoRoot = resolve(import.meta.dirname, "../../..");
		const { templates, diagnostics } = loadPromptTemplates({
			cwd: repoRoot,
			agentDir: resolve(repoRoot, ".octocode/nonexistent-global-agent"),
			promptPaths: [],
			includeDefaults: true,
		});
		expect(diagnostics).toEqual([]);
		const byName = new Map(templates.map((template) => [template.name, template]));
		for (const name of ["check-flows", "fix-flows", "optimize-flow", "audit-feature"]) {
			const template = byName.get(name);
			expect(template, `expected .octocode/prompts/${name}.md to load`).toBeDefined();
			expect(template?.description.length).toBeGreaterThan(10);
			expect(template?.content.toLowerCase()).toContain("correct");
		}
		const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.name));
		for (const name of byName.keys()) {
			expect(builtinNames.has(name)).toBe(false);
		}
	});
});
