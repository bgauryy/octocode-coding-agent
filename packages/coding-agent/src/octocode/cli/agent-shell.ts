import { setShellPathEntries, setShellVariables } from "../../utils/shell.ts";
import { say } from "../shared/commands.ts";
import { rmGuardVariables } from "./rm-guard-env.ts";
import { octocodeShimDir, octocodeShimError } from "./shim.ts";

/** What every agent shell gets: `octocode`, `octocode-cli` and the checked `rm` on its PATH, and the guard's variables. */
export function prepareAgentShells(): void {
	setShellPathEntries(() => [octocodeShimDir()].filter((dir) => dir !== undefined));
	setShellVariables(rmGuardVariables);
}

/** At session start, says so when the checked `rm` is not installed. */
export function warnUncheckedDeletes(ctx: Parameters<typeof say>[0]): void {
	if (octocodeShimDir() === undefined)
		say(ctx, `Recursive deletes are not checked as they run. ${octocodeShimError()}`, "warning");
}
