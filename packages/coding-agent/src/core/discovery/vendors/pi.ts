import { existsSync } from "node:fs";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { join } from "node:path";
import { repoKey } from "../../../utils/git-repository.ts";
import { collectAncestorProjectSkillDirs } from "../../package-manager/discovery.ts";
import { makeItem } from "../roots.ts";
import { listsProject, productRoots, skillItemsIn, withinTrust } from "../sources.ts";
import type { ConfigItem, DiscoverInput } from "../types.ts";
import { mcpSource } from "./mcp-items.ts";
import { productDirectories, productFiles } from "./product-sources.ts";
import { vendorDefaultOn } from "./switch.ts";
import type { Vendor } from "./types.ts";

/** Pi's project `.pi/` (only with Pi compatibility) and global roots (`~/.pi/agent`, `~/.pi`). */
const roots = (input: DiscoverInput) => productRoots(input, "pi");

function skills(input: DiscoverInput): ConfigItem[] {
	const allRoots = roots(input);
	const project = allRoots.find((root) => root.scope === "project");
	const globals = allRoots.filter((root) => root.scope === "global");
	const projectDirs = project
		? [
				join(project.dir, "skills"),
				join(project.dir, "agent", "skills"),
				...collectAncestorProjectSkillDirs(input.cwd, ".pi"),
			].filter(
				(dir, idx, arr) =>
					withinTrust(input, dir) && arr.findIndex((other) => canonicalPath(other) === canonicalPath(dir)) === idx,
			)
		: [];
	return [
		...(project ? skillItemsIn(projectDirs, project, input) : []),
		...globals.flatMap((root) => skillItemsIn([join(root.dir, "skills")], root, input)),
	];
}

function piJsonHooks(input: DiscoverInput): ConfigItem[] {
	const globals = roots(input).filter((root) => root.scope === "global");
	const globalHooks = globals.flatMap((root) => {
		const file = join(root.dir, "hooks.json");
		return existsSync(file) ? [makeItem("hook", "hooks.json", root, file, input)] : [];
	});
	if (input.piRoots.length === 0 || !listsProject(input)) return globalHooks;
	const repoRoot = repoKey(input.cwd).root;
	const projectCandidates = [
		join(input.cwd, ".pi", "hooks.json"),
		join(input.cwd, ".pi", "agent", "hooks.json"),
		...(canonicalPath(repoRoot) !== canonicalPath(input.cwd)
			? [join(repoRoot, ".pi", "hooks.json"), join(repoRoot, ".pi", "agent", "hooks.json")]
			: []),
	].filter(
		(file, idx, arr) =>
			existsSync(file) &&
			withinTrust(input, file) &&
			arr.findIndex((other) => canonicalPath(other) === canonicalPath(file)) === idx,
	);
	const projectRoot = { product: "pi", vendor: "pi", scope: "project", origin: "pi" } as const;
	return [...globalHooks, ...projectCandidates.map((file) => makeItem("hook", "hooks.json", projectRoot, file, input))];
}

/** Pi's folders. JSON hooks (`hooks.json`) load; models, settings and keybindings load whatever the switch says. */
export const piVendor: Vendor = {
	id: "pi",
	label: "Pi",
	defaultOn: vendorDefaultOn("pi"),
	switchable: true,
	alwaysOn: ["model", "setting", "keybinding"],
	sources: [
		{ kind: "skill", discover: skills },
		...productDirectories(roots),
		{ kind: "hook", discover: piJsonHooks },
		...productFiles(roots),
		// `.pi/mcp.json` belongs to Pi's project folder, which exists only with Pi compatibility.
		{
			kind: "mcp",
			discover: (input) =>
				mcpSource("pi")
					.discover(input)
					.filter((item) => item.provenance.scope !== "project" || input.piRoots.length > 0),
		},
	],
};
