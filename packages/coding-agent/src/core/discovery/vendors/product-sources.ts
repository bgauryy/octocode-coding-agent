import { existsSync } from "node:fs";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../../../config.ts";
import { modelFilesIn, projectModelDirs } from "../../model-config/project.ts";
import { collectAutoPromptEntries, collectAutoThemeEntries } from "../../package-manager/auto-entries.ts";
import { type ConfigRoot, makeItem, themeName } from "../roots.ts";
import { contextItems, directoryItems, namedFileItems, PROMPT_FILES, promptName, withinTrust } from "../sources.ts";
import type { DiscoverInput, DiscoverySource } from "../types.ts";

type Roots = (input: DiscoverInput) => ConfigRoot[];

export function productDirectories(roots: Roots): DiscoverySource[] {
	return [
		{
			kind: "prompt",
			discover: (input) =>
				directoryItems("prompt", "prompts", collectAutoPromptEntries, promptName, roots(input), input),
		},
		{
			kind: "theme",
			discover: (input) => directoryItems("theme", "themes", collectAutoThemeEntries, themeName, roots(input), input),
		},
	];
}
export function productFiles(roots: Roots): DiscoverySource[] {
	return [
		{ kind: "context", discover: (input) => contextItems(roots(input), input) },
		{
			kind: "systemPrompt",
			discover: (input) =>
				namedFileItems("systemPrompt", PROMPT_FILES.systemPrompt, ["project", "global"], roots(input), input),
		},
		{
			kind: "appendSystemPrompt",
			discover: (input) =>
				namedFileItems(
					"appendSystemPrompt",
					PROMPT_FILES.appendSystemPrompt,
					["project", "global"],
					roots(input),
					input,
				),
		},
		{
			kind: "keybinding",
			discover: (input) => namedFileItems("keybinding", "keybindings.json", ["global"], roots(input), input),
		},
		// Layered files: every one that exists is read, Octocode's over Pi's and project over global within a product.
		{
			kind: "model",
			discover: (input) => {
				const seen = new Set<string>();
				const dedupe = <T extends { provenance: { path: string } }>(items: T[]): T[] =>
					items.filter((item) => {
						const key = canonicalPath(item.provenance.path);
						if (seen.has(key)) return false;
						seen.add(key);
						return true;
					});
				return dedupe(
					roots(input).flatMap((root) => {
						if (root.scope === "project") {
							const dirName = root.product === "octocode" ? CONFIG_DIR_NAME : ".pi";
							return projectModelDirs(input.cwd)
								.filter((dir) => withinTrust(input, dir))
								.flatMap((dir) => {
									const productDir = join(dir, dirName);
									return modelFilesIn(productDir, root.product)
										.filter((file) => existsSync(file))
										.map((file) => makeItem("model", "models.json", root, file, input));
								});
						}
						// Global Pi roots already include both `~/.pi/agent` and `~/.pi` in precedence order.
						return namedFileItems("model", "models.json", ["global"], [root], input);
					}),
				);
			},
		},
		{
			kind: "setting",
			discover: (input) => namedFileItems("setting", "settings.json", ["project", "global"], roots(input), input),
		},
	];
}
