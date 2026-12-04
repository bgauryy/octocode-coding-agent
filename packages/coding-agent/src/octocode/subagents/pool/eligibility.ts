import path from "node:path";
import { getCliInvocation, getPackageDir, isBunBinary } from "../../../config.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { type AgentProfile, profileSelectsBrowser } from "../profiles.ts";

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
 * What the choice of engine reads about a run. A run that exists and a run only planned (the slot lane is chosen before
 * the run is claimed) both reduce to these, so the router and the lane probe ask the same question of the same facts.
 */
export interface PoolRouteFacts {
	readonly profile?: AgentProfile | undefined;
	/** Desktop apps the task asked to control. */
	readonly desktopApps?: readonly string[] | undefined;
	/** The child relays its dialogs to the parent's UI. */
	readonly relay?: boolean | undefined;
	/** The run has a parent session to relay to. */
	readonly hasParentSession: boolean;
}

/** The facts of a run that exists. */
export const routeFactsOf = (run: ChildRun): PoolRouteFacts => ({
	profile: run.profile,
	desktopApps: run.identity.desktopApps,
	relay: run.identity.relay,
	hasParentSession: run.host !== undefined,
});

/**
 * Whether a run runs in the Rust runtime in `"auto"` mode: the runtime serves the child's real session (its tools,
 * hooks, permission mode, MCP servers, sandbox, team mail and any model), so a run qualifies unless it needs what only a
 * process gives: the standard CLI entry (scripted test stand-ins stay on `process`), a visible browser or desktop
 * control, and a parent session to relay its dialogs to when it relays them. The one predicate of the router and of the slot lane.
 */
export function isPoolEligible(facts: PoolRouteFacts, cli: CliInvocation = getCliInvocation()): boolean {
	if (!usesStandardCliEntry(cli)) return false;
	const { profile } = facts;
	if (profile && (profile.headless === false || profileSelectsBrowser(profile))) return false;
	if (profile?.permissions?.includes("desktop.control") || (facts.desktopApps?.length ?? 0) > 0) return false;
	return !(facts.relay === true && !facts.hasParentSession);
}

/** `isPoolEligible` for a run that exists. */
export const isPoolEligibleRun = (run: ChildRun, cli: CliInvocation = getCliInvocation()): boolean =>
	isPoolEligible(routeFactsOf(run), cli);
