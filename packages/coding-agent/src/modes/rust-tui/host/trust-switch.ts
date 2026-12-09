import { FolderNotTrustedError } from "../../../core/folder-trust.ts";
import type { InteractiveModeHost } from "./host.ts";

/**
 * Moving a running session into another folder (resume, new session with a cwd, worktree switch, import) asks about trust
 * first, in the session, and only then replaces it. A "no" keeps the current session open with a warning; it is not a crash.
 */

/** Reports a switch the trust check refused and returns true; any other error is left to the caller. */
export function warnRefusedSwitch(
	host: Pick<InteractiveModeHost, "showWarning">,
	error: unknown,
): error is FolderNotTrustedError {
	if (!(error instanceof FolderNotTrustedError)) return false;
	host.showWarning(error.message);
	return true;
}
