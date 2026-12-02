import path from "node:path";
import { getCliInvocation, getPackageDir, isBunBinary } from "../../../config.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { profileSelectsBrowser } from "../profiles.ts";
import { runHostRefusal } from "../run-host/support.ts";

type CliInvocation = { readonly command: string; readonly prefix: readonly string[] };

/**
 * Whether `cli` invokes Octocode's own standard CLI entry (`src/cli.ts`, `dist/bundle/cli.js` or compiled Bun binary)
 * rather than a scripted stand-in binary installed by a test harness.
 */
function usesStandardCliEntry(cli: CliInvocation = getCliInvocation()): boolean {
	if (isBunBinary && cli.prefix.length === 0) return true;
	const entry = cli.prefix[cli.prefix.length - 1];
	if (!entry) return false;
	const packageDir = getPackageDir();
	const resolved = path.resolve(entry);
	return (
		resolved === path.resolve(packageDir, "src", "cli.ts") ||
		resolved === path.resolve(packageDir, "dist", "bundle", "cli.js")
	);
}

/**
 * Whether `run` runs in the Rust pool in `"auto"` mode: the pool serves the child's real session (its tools, hooks,
 * permission mode, MCP servers and any model), so a run qualifies when it needs none of what a process gives:
 * the standard CLI entry (scripted test stand-ins stay on `process`), no browser or desktop control, no team child that
 * can receive messages (`parentId` set and `parentWaits` false: the runtime has no steer for mail yet), and a run host
 * that can serve it (`runHostRefusal`).
 */
export function isPoolEligibleRun(run: ChildRun, cli: CliInvocation = getCliInvocation()): boolean {
	if (!usesStandardCliEntry(cli)) return false;
	const { profile, identity } = run;
	if (profile && (profile.headless === false || profileSelectsBrowser(profile))) return false;
	if (profile?.permissions?.includes("desktop.control") || (identity.desktopApps?.length ?? 0) > 0) return false;
	if (identity.parentId && !identity.parentWaits) return false;
	return runHostRefusal(run) === undefined;
}
