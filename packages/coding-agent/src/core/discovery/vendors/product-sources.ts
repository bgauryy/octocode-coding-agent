import { dirname } from "node:path";
import { modelFilesIn } from "../../model-config/project.ts";
import { collectAutoPromptEntries, collectAutoThemeEntries } from "../../package-manager/auto-entries.ts";
import { type ConfigRoot, themeName } from "../roots.ts";
import { contextItems, directoryItems, namedFileItems, promptName } from "../sources.ts";
import type { DiscoverInput, DiscoverySource } from "../types.ts";

type Roots = (input: DiscoverInput) => ConfigRoot[];

// Pi inserts its legacy hook listing between directories and named files.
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
			discover: (input) => namedFileItems("systemPrompt", "SYSTEM.md", ["project", "global"], roots(input), input),
		},
		{
			kind: "appendSystemPrompt",
			discover: (input) =>
				namedFileItems("appendSystemPrompt", "APPEND_SYSTEM.md", ["project", "global"], roots(input), input),
		},
		{
			kind: "keybinding",
			discover: (input) => namedFileItems("keybinding", "keybindings.json", ["global"], roots(input), input),
		},
		// Layered files: every one that exists is read, Octocode's over Pi's and project over global within a product.
		{
			kind: "model",
			discover: (input) =>
				namedFileItems(
					"model",
					"models.json",
					["project", "global"],
					roots(input).flatMap((root) =>
						root.scope === "project"
							? modelFilesIn(root.dir, root.product).map((path) => ({ ...root, dir: dirname(path) }))
							: [root],
					),
					input,
				),
		},
		{
			kind: "setting",
			discover: (input) => namedFileItems("setting", "settings.json", ["project", "global"], roots(input), input),
		},
	];
}
