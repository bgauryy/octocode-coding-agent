import { readFileSync } from "node:fs";
import { ISOLATED, MAIN_FULL, MAIN_MANUAL, MAIN_WORKSPACE, MAIN, PLANNING, READ_ONLY, SHARED } from "./facts.ts";
import type { CorpusCase } from "./types.ts";
import { CONSTRUCT_COMMANDS, CONSTRUCT_INPUTS, PATH_COMMANDS } from "./constructs.ts";
import { CREDENTIAL_CASES, FILE_CASES, MCP_CASES } from "./tables.ts";
import {
	GIT_STATE_EXTRA,
	ISOLATED_EXTRA,
	LOOP_EXTRA,
	MODE_EXTRA,
	PLAN_EXTRA,
	RESERVATION_EXTRA,
} from "./tables-extra.ts";
import { PATH_CASES } from "./path-cases.ts";
import { SHELL_MODE_CASES } from "./shell-mode-cases.ts";
import { LOOP_CASES, METADATA_CASES, PEER_CASES, RESERVATION_CASES } from "./tables-gates.ts";

/** The shell commands the existing permission tests use (`commands.json`: each with the test files it appears in). */
interface Harvested {
	command: string;
	source: string[];
}
const harvested: Harvested[] = JSON.parse(
	readFileSync(new URL("./commands.json", import.meta.url), "utf8"),
) as Harvested[];

const short = (files: string[]): string[] => files.map((file) => file.replace(/\.test\.ts$/, ""));
const bash = (command: string) => ({ command });

/** Modes the permission tests exercise a handful of commands in; the rest run in `full` only. */
const MODE_TESTS = new Set([
	"permission-gate.test.ts",
	"permission-mode.test.ts",
	"permission-bash-write-bypass.test.ts",
	"permission-lifecycle.test.ts",
]);

/** Every harvested command through the steps a pure function of (tool, input, facts) decides. */
function commandCases(): CorpusCase[] {
	const cases: CorpusCase[] = [];
	for (const { command, source } of harvested) {
		const from = short(source);
		const input = bash(command);
		cases.push(
			{ step: "permission", area: "read-only-role", source: from, tool: "bash", input, facts: READ_ONLY },
			{ step: "permission", area: "main-session", source: from, tool: "bash", input, facts: MAIN_FULL },
			{ step: "plan-mode", area: "plan-reader", source: from, tool: "bash", input, facts: PLANNING },
		);
		if (/\bgit\b/.test(command))
			cases.push({ step: "git-state", area: "shared-tree", source: from, tool: "bash", input, facts: SHARED });
		if (command.includes("MAIN")) {
			const spelled = bash(command.replaceAll("MAIN", MAIN));
			cases.push({
				step: "permission",
				area: "isolated-tree",
				source: from,
				tool: "bash",
				input: spelled,
				facts: ISOLATED,
			});
		}
		if (source.some((file) => MODE_TESTS.has(file)))
			cases.push(
				{ step: "permission", area: "mode", source: from, tool: "bash", input, facts: MAIN_WORKSPACE },
				{ step: "permission", area: "mode", source: from, tool: "bash", input, facts: MAIN_MANUAL },
			);
	}
	return cases;
}

/** The constructs of `constructs.ts` through the steps a pure function of (tool, input, facts) decides. */
function constructCases(): CorpusCase[] {
	const inputs = [...CONSTRUCT_COMMANDS.map(bash), ...PATH_COMMANDS.map(bash), ...CONSTRUCT_INPUTS];
	return inputs.flatMap((input) => [
		{ step: "permission", area: "read-only-role", source: ["shell-constructs"], tool: "bash", input, facts: READ_ONLY },
		{ step: "plan-mode", area: "plan-reader", source: ["shell-constructs"], tool: "bash", input, facts: PLANNING },
	]);
}

/** The whole corpus, in a stable order, without duplicates (same step, tool, input and facts). */
export function corpusCases(): CorpusCase[] {
	const all = [
		...commandCases(),
		...constructCases(),
		...FILE_CASES,
		...CREDENTIAL_CASES,
		...MCP_CASES,
		...METADATA_CASES,
		...RESERVATION_CASES,
		...PEER_CASES,
		...LOOP_CASES,
		...GIT_STATE_EXTRA,
		...ISOLATED_EXTRA,
		...RESERVATION_EXTRA,
		...LOOP_EXTRA,
		...PLAN_EXTRA,
		...MODE_EXTRA,
		...PATH_CASES,
		...SHELL_MODE_CASES,
	];
	const seen = new Set<string>();
	return all.filter((one) => {
		const key = JSON.stringify([one.step, one.area, one.tool, one.input, one.facts, one.layout, one.volume]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
