/**
 * The shell-classification tables the Rust policy crate loads (`crates/octocode-core-policy/fixtures/shell-tables.json`):
 * which programs read, write, run code or run another program, by the TypeScript lists that own them. Exported lists are
 * read from their modules. A list the module keeps private (`READERS`, the wrapper option tables, the variable lists) is
 * read from its source text and checked against what the module itself decides, so a list that moves or changes shape
 * fails here instead of drifting. A rule that is code, not a list (the writing-option tests, sed and awk scanning, the
 * regular expressions), is ported to Rust by hand and exercised by the corpus. The lists of the families Rust decides alone
 * (git state, plan-mode tools) are not here: `permission/gate-lists.json` owns them and the Rust crate reads it directly.
 */

import { readFileSync } from "node:fs";
import { LOOP_HALT_AT } from "../loop-counts.ts";
import { RUNS_LATER_ANYWHERE, RUNS_LATER_AT_ROOT } from "../../../src/octocode/permission/file-access.ts";
import { agentStateLists, LOADED_BY_LATER_SESSIONS } from "../../../src/octocode/permission/later-session-loaded.ts";
import { MATRIX } from "../../../src/octocode/permission/action-classes.ts";
import { SETS_VARIABLES } from "../../../src/octocode/permission/bash-variables.ts";
import {
	ALL_OPERANDS,
	DESTINATION_ONLY,
	FIND_ACTIONS,
	GIT_MUTATING,
	GIT_OPTION_VALUES,
	OPAQUE_WRITERS,
	PACKAGE_CONFIG_WRITES,
	PACKAGE_MANAGERS,
	PACKAGE_MUTATING,
	PACKAGE_RUNNERS,
	SHELL_PROGRAMS,
	WORD_WRITERS,
} from "../../../src/octocode/permission/shell/program-forms.ts";
import { GIT_READERS, readerStage } from "../../../src/octocode/permission/shell/read-only.ts";
import { SHELLS } from "../../../src/octocode/permission/shell/words.ts";
import { WRITER_PROGRAMS } from "../../../src/octocode/permission/shell/writers.ts";
import { LEADING_OPERANDS, optionWidth, WRAPPERS } from "../../../src/octocode/permission/shell/wrapper-options.ts";

const SHELL = "../../../src/octocode/permission/";
const read = (file: string): string => readFileSync(new URL(`${SHELL}${file}`, import.meta.url), "utf8");

/** The text between the parenthesis that opens at `open` and its match. */
function balanced(text: string, open: number, pair = "()"): string {
	let depth = 0;
	for (let at = open; at < text.length; at++) {
		const char = text[at];
		if (char === "/" && text[at + 1] === "/") {
			at = text.indexOf("\n", at);
			if (at < 0) break;
		} else if (char === '"' || char === "'" || char === "`" || char === "/") {
			if (char === "/") continue;
			at++;
			while (at < text.length && text[at] !== char) at += text[at] === "\\" ? 2 : 1;
		} else if (char === pair[0]) depth++;
		else if (char === pair[1] && --depth === 0) return text.slice(open + 1, at);
	}
	throw new Error(`unbalanced ${pair} at ${open}`);
}

const strings = (text: string): string[] =>
	[...text.replace(/\/\/[^\n]*/g, "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(
		(match) => JSON.parse(`"${match[1]}"`) as string,
	);

/** The string literals of `const NAME = new Set(…)` in `file`. */
function setLiteral(file: string, name: string): string[] {
	const text = read(file);
	const at = text.search(new RegExp(`const ${name}\\b`));
	if (at < 0) throw new Error(`${file}: no ${name}`);
	const open = text.indexOf("new Set(", at) + "new Set".length;
	const found = strings(balanced(text, open));
	if (found.length === 0) throw new Error(`${file}: ${name} has no strings`);
	return found;
}

/** The string literals of each `key: new Set(…)` of `const NAME … = { … }` in `file`. */
function recordOfSets(file: string, name: string): Record<string, string[]> {
	const text = read(file);
	const at = text.search(new RegExp(`const ${name}\\b`));
	if (at < 0) throw new Error(`${file}: no ${name}`);
	const body = balanced(text, text.indexOf("= {", at) + 2, "{}");
	const found: Record<string, string[]> = {};
	for (const match of body.matchAll(/(?:^|\n)\s*(\w+): new Set\(/g)) {
		const open = match.index + match[0].length - 1;
		found[match[1]] = strings(balanced(body, open));
	}
	if (Object.keys(found).length === 0) throw new Error(`${file}: ${name} has no sets`);
	return found;
}

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** A list read from source must agree with what the module decides: each entry is known to it, and others are not. */
function checkedAgainst(name: string, found: string[], decides: (entry: string) => boolean, outside: string[]): void {
	for (const entry of found)
		if (!decides(entry)) throw new Error(`${name}: ${entry} is in the list but the module disagrees`);
	for (const entry of outside)
		if (!found.includes(entry) && decides(entry))
			throw new Error(`${name}: the module accepts ${entry}, the list lacks it`);
}

/** The source of the regular expression `const NAME = /…/flags;` in `file`, as a pattern both engines read. */
function regexLiteral(file: string, name: string): string {
	const match = new RegExp(`const ${name} = /(.+)/[a-z]*;`).exec(read(file));
	if (!match) throw new Error(`${file}: no regular expression ${name}`);
	return match[1];
}

export function shellTables(): Record<string, unknown> {
	const readers = setLiteral("shell/read-only.ts", "READERS");
	checkedAgainst("READERS", readers, (name) => readerStage([name]), [...WORD_WRITERS, "node", "python3", "sed", "awk"]);
	const optionArgs = recordOfSets("shell/wrapper-options.ts", "OPTION_ARGS");
	const flags = recordOfSets("shell/wrapper-options.ts", "FLAGS");
	for (const [wrapper, options] of Object.entries(optionArgs))
		checkedAgainst(`OPTION_ARGS.${wrapper}`, options, (option) => optionWidth(wrapper, option) === 2, []);
	for (const [wrapper, options] of Object.entries(flags))
		checkedAgainst(`FLAGS.${wrapper}`, options, (option) => optionWidth(wrapper, option) === 1, []);
	const pairs = (map: Record<string, string[]>): Record<string, string[]> =>
		Object.fromEntries(Object.entries(map).map(([key, list]) => [key, sorted(list)]));
	const packageConfig = Object.fromEntries([...PACKAGE_CONFIG_WRITES].map(([key, set]) => [key, sorted(set)]));
	const agent = agentStateLists();
	return {
		runsLaterAtRoot: [...RUNS_LATER_AT_ROOT],
		runsLaterAnywhere: sorted(RUNS_LATER_ANYWHERE),
		loadedByLaterSessions: [...LOADED_BY_LATER_SESSIONS],
		agentStateNames: agent.state,
		agentStatePrefix: agent.prefix,
		agentNotDataNames: agent.notData,
		readers: sorted(readers),
		gitReaders: sorted(GIT_READERS),
		wrappers: sorted(WRAPPERS),
		leadingOperands: LEADING_OPERANDS,
		wrapperOptionValues: pairs(optionArgs),
		wrapperFlags: pairs(flags),
		allOperands: sorted(ALL_OPERANDS),
		destinationOnly: sorted(DESTINATION_ONLY),
		packageRunners: sorted(PACKAGE_RUNNERS),
		gitMutating: sorted(GIT_MUTATING),
		packageManagers: sorted(PACKAGE_MANAGERS),
		packageMutating: sorted(PACKAGE_MUTATING),
		packageConfigWrites: packageConfig,
		opaqueWriters: sorted(OPAQUE_WRITERS),
		shellPrograms: sorted(SHELL_PROGRAMS),
		shells: sorted(SHELLS),
		findActions: sorted(FIND_ACTIONS),
		wordWriters: sorted(WORD_WRITERS),
		writerPrograms: sorted(WRITER_PROGRAMS),
		compressors: sorted(setLiteral("shell/writers.ts", "COMPRESSORS")),
		sevenZip: sorted(setLiteral("shell/writers.ts", "SEVEN_ZIP")),
		gitOptionValues: sorted(GIT_OPTION_VALUES),
		setsVariables: sorted(SETS_VARIABLES),
		dataVariables: sorted(setLiteral("shell/environment.ts", "DATA_VARIABLES")),
		shellVariables: sorted(setLiteral("shell/environment.ts", "SHELL_VARIABLES")),
		homeVariables: sorted(setLiteral("shell/environment.ts", "HOME_VARIABLES")),
		homeSafePrograms: sorted(setLiteral("shell/environment.ts", "HOME_SAFE_PROGRAMS")),
		gitHarmlessPrograms: sorted(setLiteral("shell/git-programs.ts", "HARMLESS_PROGRAMS")),
		gitDataKeys: sorted(setLiteral("shell/git-programs.ts", "DATA_KEYS")),
		gitDataSections: sorted(setLiteral("shell/git-programs.ts", "DATA_SECTIONS")),
		gitProgramKeys: sorted(setLiteral("shell/git-programs.ts", "PROGRAM_KEYS")),
		gitProgramVariables: sorted(setLiteral("shell/git-programs.ts", "PROGRAM_VARIABLES")),
		gitLocationVariables: sorted(setLiteral("shell/git-programs.ts", "LOCATION_VARIABLES")),
		gitConfigFiles: sorted(setLiteral("shell/git-programs.ts", "CONFIG_FILES")),
		roleGitGlobals: sorted(setLiteral("shell/git-forms.ts", "ROLE_GLOBALS")),
		remoteShells: sorted(setLiteral("shell/role-exec.ts", "REMOTE_SHELLS")),
		ghReads: sorted(setLiteral("shell/role-exec.ts", "GH_READS")),
		gitRefPlumbing: sorted(setLiteral("shell/git-forms.ts", "REF_PLUMBING")),
		modeRules: Object.fromEntries(Object.entries(MATRIX).map(([action, { rules }]) => [action, rules])),
		loopExempt: sorted(setLiteral("../loop-guard.ts", "EXEMPT")),
		loopWaiting: regexLiteral("../loop-guard.ts", "WAITING"),
		loopHaltAt: LOOP_HALT_AT,
		formatRunners: sorted(setLiteral("../team/repo-wide-format.ts", "RUNNERS")),
		formatScriptRuns: sorted(setLiteral("../team/repo-wide-format.ts", "SCRIPT_RUNS")),
		formatReadOnlyFlags: sorted(setLiteral("../team/repo-wide-format.ts", "READ_ONLY_FLAGS")),
		formatWholeTree: sorted(setLiteral("../team/repo-wide-format.ts", "WHOLE_TREE")),
	};
}
