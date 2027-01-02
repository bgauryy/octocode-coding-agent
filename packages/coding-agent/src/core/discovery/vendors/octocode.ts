import { existsSync } from "node:fs";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { basename, join } from "node:path";
import { globalPaths } from "../../../storage/state-paths.ts";
import { repoKey } from "../../../utils/git-repository.ts";
import { productDirectories, productFiles } from "./product-sources.ts";
import { collectAncestorProjectSkillDirs } from "../../package-manager/discovery.ts";
import { collectionSkillFiles } from "../../skills/collection.ts";
import { hostPluginStore } from "../../extensibility/host-plugins.ts";
import { insideProject } from "../../extensibility/toggles.ts";
import { inspectPluginHooks } from "../../plugin-hooks.ts";
import { resolveConfiguredPlugin } from "../../plugin-manifest.ts";
import { configuredPlugins } from "../../plugin-settings.ts";
import { makeItem } from "../roots.ts";
import {
	externalSkillsEnabled,
	hookFileItems,
	listsProject,
	productRoots,
	skillItemsIn,
	withinTrust,
} from "../sources.ts";
import type { ConfigItem, DiscoverInput } from "../types.ts";
import { mcpSource } from "./mcp-items.ts";
import { vendorDefaultOn } from "./switch.ts";
import type { Vendor } from "./types.ts";

const roots = (input: DiscoverInput) => productRoots(input, "octocode");

/**
 * `.octocode/skills` (and the repository root's from a subdirectory), the global directory's
 * and shared custom skills, then the collection.
 */
function skills(input: DiscoverInput): ConfigItem[] {
	const project = roots(input).find((root) => root.scope === "project");
	const global = { product: "octocode", scope: "global", origin: "octocode" } as const;
	const globalDirs = [join(input.agentDir, "skills")];
	const env = input.env ?? process.env;
	const home = globalPaths(env, input.home);
	if (externalSkillsEnabled(env)) {
		const extraCandidates = [join(home.home, "skills"), home.skills];
		for (const dir of extraCandidates) {
			if (!globalDirs.some((existing) => canonicalPath(existing) === canonicalPath(dir))) globalDirs.push(dir);
		}
	}
	const projectDirs = project
		? [
				join(project.dir, "skills"),

				...collectAncestorProjectSkillDirs(input.cwd),
			].filter((dir, idx, arr) => arr.findIndex((other) => canonicalPath(other) === canonicalPath(dir)) === idx)
		: [];
	const builtinDirs =
		typeof input.builtinSkillsDir === "string" ? [input.builtinSkillsDir] : [...(input.builtinSkillsDir ?? [])];
	return [
		...(project
			? skillItemsIn(
					projectDirs.filter((dir) => withinTrust(input, dir)),
					project,
					input,
				)
			: []),
		...skillItemsIn(globalDirs, global, input),
		...(builtinDirs.length > 0
			? skillItemsIn(builtinDirs, { product: "octocode", scope: "builtin", origin: "bundled" }, input, {
					collect: collectionSkillFiles,
				})
			: []),
	];
}

/** Read the configured home and trusted project hook files, then plugins. */
function hooks(input: DiscoverInput): ConfigItem[] {
	const env = input.env ?? process.env;
	const globalHookFiles = [globalPaths(env, input.home).hooks];
	const repoRoot = repoKey(input.cwd).root;
	const hooksIn = (dir: string, always: boolean) =>
		[join(dir, ".octocode", "hooks.json")].filter((file) => always || existsSync(file));
	const projectHookCandidates = [
		...(canonicalPath(repoRoot) !== canonicalPath(input.cwd) ? hooksIn(input.cwd, false) : []),
		...hooksIn(repoRoot, true),
	].filter(
		(file, idx, arr) =>
			withinTrust(input, file) && arr.findIndex((other) => canonicalPath(other) === canonicalPath(file)) === idx,
	);
	const items = [
		...hookFileItems(globalHookFiles, "octocode", "global", input),
		...(listsProject(input) ? hookFileItems(projectHookCandidates, "octocode", "project", input) : []),
	];
	for (const entry of configuredPlugins(input.plugins, () => undefined)) {
		for (const definition of inspectPluginHooks(entry).definitions) {
			const scope = insideProject(entry.path, input.cwd) ? "project" : "global";
			const root = { product: "octocode", scope, origin: "plugin" } as const;
			const item = makeItem("hook", basename(definition.source), root, definition.source, input);
			items.push(entry.enabled === false ? { ...item, loaded: false, diagnostics: ["plugin is off"] } : item);
		}
	}
	return items;
}

/**
 * The plugins in `input.plugins` (the `plugins` settings in effect): name from the manifest, a switched-off plugin not
 * loaded. One that Claude Code or Codex installed is the user's choice once named there, so it loads whatever that
 * harness's switch says; `hostPlugin` only records where it came from.
 */
function plugins(input: DiscoverInput): ConfigItem[] {
	return configuredPlugins(input.plugins, () => undefined).map((entry) => {
		const { manifest, failure, errors } = resolveConfiguredPlugin(entry);
		const scope = insideProject(entry.path, input.cwd) ? "project" : "global";
		const name = manifest?.name ?? basename(entry.path);
		const hostPlugin = hostPluginStore(entry.path, input.home, input.env ?? process.env);
		const root = { product: "octocode", scope, origin: "plugin" } as const;
		const item = makeItem("plugin", name, root, entry.path, input, hostPlugin ? { hostPlugin } : {});
		const diagnostics = [...(manifest ? [] : [failure ?? "plugin manifest not found"]), ...errors];
		const off = entry.enabled === false;
		return {
			...item,
			loaded: item.loaded && !off && !!manifest,
			diagnostics: off ? ["plugin is off", ...diagnostics] : diagnostics,
		};
	});
}

/** Octocode's own folders: `.octocode/` in the project and the global directory. Always on. */
export const octocodeVendor: Vendor = {
	id: "octocode",
	label: "Octocode",
	defaultOn: vendorDefaultOn("octocode"),
	switchable: false,
	sources: [
		{ kind: "skill", discover: skills },
		...productDirectories(roots),
		...productFiles(roots),
		{ kind: "hook", discover: hooks },
		{ kind: "plugin", discover: plugins },
		mcpSource("octocode"),
	],
};
