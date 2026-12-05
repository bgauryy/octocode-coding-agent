import { shellParse } from "../permission/shell/native.ts";

/**
 * Whether clearing may replace a bash result with a placeholder that says "run the call again": running the line again
 * only prints. It accepts what `readOnlyCommand` accepts, and also a line whose `sed` only prints and whose `awk` reads
 * its whole program and finds no redirect, pipe, `system` or `getline`, with no write target in the line. The Rust parse
 * decides it.
 *
 * Clearing keeps its own rule because `readOnlyCommand` gates plan mode and the reservation gate, where a wider reading
 * would let a command run unchecked; here a wrong "yes" costs one re-run of a printing command whose output was saved.
 */
export const clearableBash = (command: string, shell: "bash" | "powershell"): boolean =>
	shellParse<boolean>("clearable", { command, powershell: shell === "powershell" });
