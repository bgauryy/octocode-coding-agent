import path from "node:path";
import { writeScratchFile } from "../child-sessions/report-artifact.ts";

/** The file in a child's scratch folder that holds its brief; the identity names it, so a compaction cannot lose the task. */
export const BRIEF_FILE = "brief.md";

/**
 * Saves the brief the child was given to its scratch folder and returns the file, or undefined when there is no scratch
 * folder or it refuses the write (a link, a full disk): the child then has only the task message, as before.
 */
export function saveBrief(scratch: string | undefined, brief: string): string | undefined {
	if (!scratch) return undefined;
	const file = path.join(scratch, BRIEF_FILE);
	try {
		writeScratchFile(file, brief);
		return file;
	} catch {
		return undefined;
	}
}
