/**
 * Shell constructs the bash parse treats specially that the harvested test commands (`commands.json`) do not cover
 * (`constructs.json`): quoting forms that spell another word, assignments in front of commands and given to wrappers,
 * redirections and here-documents, wrappers and their options, option abbreviations, loops, `cd` sequences, arithmetic
 * the shell evaluates, substitutions, syntax the parser rejects, and unusual whitespace. Each runs through the read-only
 * role and plan mode, so the Rust classification is compared with TypeScript's on every one of them.
 *
 * - `commands`: plain commands, the decision depends on the text alone;
 * - `paths`: where a write lands (the folders a read-only role may write, the state it may not, temporary folders,
 *   devices, home, siblings of the workspace, paths that climb out of it) and the pipeline, `tee`, `cat`, `head`, loop and
 *   `cd` shapes whose write targets the parse has to place;
 * - `inputs`: inputs that carry more than a command (the shell type and the background flag the plan gate and the role read).
 */
import { readFileSync } from "node:fs";

interface Constructs {
	commands: string[];
	paths: string[];
	inputs: Array<Record<string, unknown>>;
}

const constructs = JSON.parse(readFileSync(new URL("./constructs.json", import.meta.url), "utf8")) as Constructs;

export const CONSTRUCT_COMMANDS: readonly string[] = constructs.commands;
export const PATH_COMMANDS: readonly string[] = constructs.paths;
export const CONSTRUCT_INPUTS: ReadonlyArray<Record<string, unknown>> = constructs.inputs;
