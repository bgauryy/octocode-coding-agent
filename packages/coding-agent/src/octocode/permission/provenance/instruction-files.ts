import os from "node:os";
import path from "node:path";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { getAgentDir, getPiConfigDirs } from "../../../config.ts";
import { configRoots } from "../../../core/discovery/roots.ts";
import { CONTEXT_FILE_CANDIDATES, PROMPT_FILES } from "../../../core/discovery/sources.ts";
import { resolveToolPath } from "../../shared/home.ts";
import { isWorkspaceReader } from "../../shared/local-reads.ts";
import { shellPath } from "../file-access.ts";
import { SHELL_TOOLS } from "../shell.ts";
import { shellMutation } from "../shell/mutation.ts";
import { toolEffect } from "../tool-effects.ts";
import { leaves, str } from "./leaves.ts";
import { isNetworkCommand } from "./network.ts";

const fold = (name: string): string => name.toLowerCase();
const CONTEXT_FILE_NAMES = new Set(CONTEXT_FILE_CANDIDATES.map(fold));
const PROMPT_FILE_NAMES = new Set(Object.values(PROMPT_FILES).map(fold));

/** Whether `file` (absolute) is a system prompt file where a session looks for one: a global folder, or the project folder of any folder a session can start in. */
function isPromptFile(file: string): boolean {
	if (!PROMPT_FILE_NAMES.has(fold(path.basename(file)))) return false;
	const folder = path.dirname(file);
	const agentDir = getAgentDir();
	const roots = configRoots({
		cwd: path.dirname(folder),
		agentDir,
		home: os.homedir(),
		projectTrusted: true,
		piRoots: getPiConfigDirs(agentDir),
	});
	return roots.some(({ dir }) => fold(canonicalPath(dir)) === fold(canonicalPath(folder)));
}

/** Whether later sessions load `file` (absolute) as instructions, as spelled or through a link: `AGENTS.md` in any folder, `SYSTEM.md` in a config folder, any letter case. */
export const loadsAsInstructions = (file: string): boolean =>
	[file, canonicalPath(file)].some((name) => CONTEXT_FILE_NAMES.has(fold(path.basename(name))) || isPromptFile(name));

/** The words of a text that could be a path. */
const pathWords = (text: string): string[] => text.split(/[\s'"`=;,|&<>(){}]+/).filter((word) => word !== "");

/** The lines of a patch that name the file it changes. */
const PATCH_TARGET = /^(?:\+\+\+ |\*\*\* (?:Add|Update) File: |\*\*\* Move to: |(?:rename|copy) to )(.+)$/gm;

/** Whether a tool argument is the path of an instruction file, or a patch that changes one. */
const argumentNames = (value: string, cwd: string): boolean =>
	[
		...(/\s/.test(value.trim()) ? [] : [value.trim()]),
		...[...value.matchAll(PATCH_TARGET)].map((line) => line[1]),
	].some((file) => file !== "" && loadsAsInstructions(resolveToolPath(cwd, file.split("\t")[0].trim())));

/** Commands that change the files their input names (`git apply`, `patch`), as `shellMutation` describes them. */
const APPLIES_PATCH = /^(?:git (?:apply|am)|patch)\b/;
/** Downloads that name the file after the URL (`wget URL`, `curl -O URL`), as `shellMutation` describes them. */
const SAVES_BY_URL = /^(?:wget|curl)\b/;

/** A `wget` that prints what it downloads (`-O-`, `-qO- URL`) and saves nothing. */
const PRINTS_DOWNLOAD = /\swget\s(?:[^;&|\n]*\s)?(?:-[a-zA-Z]*O|--output-document(?:=|\s))\s*-(?=\s|$)/;

/** Whether a target spelled with an expansion (`"$F"`, `$DIR/AGENTS.md`) could be an instruction file: its name is computed, or is one. */
function couldBeInstructions(target: string): boolean {
	const name = target.slice(target.lastIndexOf("/") + 1).replace(/["']/g, "");
	const computed = name === "" || /[$`*?[\]{}()\\]/.test(name);
	return computed || CONTEXT_FILE_NAMES.has(fold(name)) || PROMPT_FILE_NAMES.has(fold(name));
}

/** What a shell command does to instruction files: writes one for certain, or writes somewhere that could be one. */
function shellWrites(command: string, cwd: string): "yes" | "maybe" | undefined {
	const { writes, areas, opaque, uncertain, unplacedWrites = [] } = shellMutation(command);
	if ([...writes, ...areas].some((file) => loadsAsInstructions(shellPath(cwd, file)))) return "yes";
	const named = () => pathWords(command).some((word) => loadsAsInstructions(shellPath(cwd, word)));
	const saves = opaque.some((change) => SAVES_BY_URL.test(change)) && !PRINTS_DOWNLOAD.test(` ${command}`);
	if (writes.length === 0 && saves && named()) return "yes";
	// A target the parse cannot place (`> "$F"`, `AGENTS.{md,txt}`) may be one.
	if (unplacedWrites.some(couldBeInstructions)) return "maybe";
	return (uncertain || opaque.some((change) => APPLIES_PATCH.test(change))) && named() ? "maybe" : undefined;
}

/**
 * Whether a call writes a file later sessions load as instructions, or could: a declared change, a shell write, or an MCP
 * call with an argument that names one. Not seen: a write by a script the command runs, and a file that held the text
 * under another name and is renamed later.
 */
export function writesInstructions(toolName: string, input: Record<string, unknown>, cwd: string): boolean {
	if (SHELL_TOOLS.has(toolName)) return shellWrites(str(input.command) ?? "", cwd) !== undefined;
	const named = () => leaves(input).some((value) => argumentNames(value, cwd));
	if (isMcpToolName(toolName)) {
		if (isWorkspaceReader(toolName)) return false;
		const command = str(input.command);
		return named() || (command !== undefined && shellWrites(command, cwd) !== undefined);
	}
	const declared = toolEffect(toolName);
	if (declared?.kind !== "write") return false;
	const changes = declared.changes?.(input);
	return changes === undefined
		? named()
		: changes.some(({ path: file }) => loadsAsInstructions(resolveToolPath(cwd, file)));
}

/** Whether a shell command puts what it downloads straight into an instruction file: outside text the session never sees. */
export const downloadsInstructions = (command: string, cwd: string): boolean =>
	isNetworkCommand(command) && shellWrites(command, cwd) === "yes";
