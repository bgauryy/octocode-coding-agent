import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findPackageDirectories } from "./package-workspaces.mjs";

/** Workspaces versioned and released on their own schedule rather than Octocode's lockstep release train. */
export const INDEPENDENT_PACKAGES = new Set([
	"@octocodeai/octocode-agentic-testkit",
	"@octocodeai/octocode-agentic-simulator",
	"@octocode-local/harness-audit",
]);

export function getPublicWorkspacePackages(root) {
	return findPackageDirectories(root)
		.map((directory) => ({
			directory,
			...JSON.parse(readFileSync(join(directory, "package.json"), "utf8")),
		}))
		.filter((pkg) => pkg.private !== true)
		.map(({ directory, name, version }) => ({ directory, name, version }));
}
