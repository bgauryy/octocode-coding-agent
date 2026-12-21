import { CONFINE_FLAGS } from "../interpreter-confinement.ts";

/** Why the reservation gate refused a command it cannot check, and what to do instead. */
export const POWERSHELL_HELD =
	"This PowerShell command was not run: the paths it writes cannot be checked against reservations, so while another agent holds one only read-only commands run. Use the file tool for edits.";
export const INTERPRETER_HELD = ({ name, cause }: { name: string; cause: string }): string =>
	`This command runs ${name} on inline code that names a path another agent has reserved, and its writes cannot be checked (${cause}). Inline code that names no reserved path runs. Instead: use the file tool for edits. ${
		name === "node" || name === "nodejs"
			? `To read with Node, put \`${CONFINE_FLAGS}\` before \`-e\`: Node then refuses writes and child processes.`
			: "To read, use the read tools."
	}`;
/** A refused run that is no interpreter: a reader given a computed word, a wrapper hiding its command, arithmetic on an unknown value. */
export const NOT_CHECKED_HELD = ({ name, cause }: { name: string; cause: string }): string =>
	`This command was not run: what it writes cannot be checked against reservations, so while another agent holds one it is refused${/^[\w.+-]+$/.test(name) ? ` (\`${name}\`)` : ""}. Why: ${cause}. Instead: use the file tool for edits; to read, use the read tools or confined Node (\`node ${CONFINE_FLAGS} …\`); or wait for the holder, or message it.`;

/**
 * A run whose writes are not in the command line: a package script (`yarn <script>`, `yarn workspace <ws> run <script>`,
 * `npm run`, `pnpm`, `bun`), `make`, a shell script file (`bash x.sh`) or a program path (`./x`). Yarn, pnpm and bun
 * subcommands that only report (`--version`, `help`, `info`, `why`, `list`, `bin`) are not. Each may follow a wrapper
 * (`VAR=x`, `env`, `time`, `nohup`, `sudo`, `command`, `exec`, with their options: `sudo -u x`) or open a quoted
 * `bash -c` string; `npx` counts too. Not opaque: `npx` of an interpreter the inline-code parse reads (`tsx`, `ts-node`,
 * `node`), and formatter runs, which the repository-wide format gate owns (`yarn oxfmt <files>` names its writes).
 */
const OPAQUE_RUNNER_PATTERN =
	/(?:^|[\r\n;&|("'`]\s*)(?:(?:[A-Za-z_]\w*=\S*|(?:env|time|nohup|sudo|command|exec)(?:\s+-\S+(?:\s+[^\s-]\S*)?)*)\s+)*(?:npx\s+(?!(?:tsx|ts-node|node|oxfmt|prettier)\b)\S|npm\s+(?:run(?:-script)?|test|start|exec)\b|(?:yarn|pnpm|bun)(?:\s+(?!(?:-v|--version|help|info|why|list|bin|oxfmt|prettier)\b)[\w@./:-]+|(?=\s*(?:$|[\r\n;&|)])))|make\b|(?:bash|sh|zsh)(?:\s+-(?!c\b)\S+)*\s+[^\s-]\S*|\.{1,2}\/\S+)/;

/** A quote that opens the code a shell or `eval` runs: after `-c` (`bash -c '…'`, `sh -ec "…"`) or `eval`, whose string is read as a command line. */
const OPENS_CODE = /(?:\s-[A-Za-z]*c|\beval)\s*$/;

/** Text before a command word: a line or stage start, then only assignments (`VAR=x`) and wrappers (`env`, `sudo`): a quote here names the program (`"./x.sh"`, `'yarn' test`). */
const COMMAND_WORD = /(?:^|[\r\n;&|(`])\s*(?:(?:[A-Za-z_]\w*=\S*|env|time|nohup|sudo|command|exec)\s+)*$/;

/**
 * The command with the text of its quoted arguments blanked, except a string that holds code (`bash -c '…'`, `eval "…"`)
 * and a `$(…)` inside double quotes: a pattern such as `rg "x; ./y"` is data, not a runner. Quote state follows the shell
 * (`\` escapes outside single quotes; `$(` nests); an unclosed quote blanks the rest.
 */
function blankData(command: string): string {
	let out = "";
	let at = 0;
	while (at < command.length) {
		const char = command[at];
		if (char === "\\") {
			out += command.slice(at, at + 2);
			at += 2;
		} else if (char === "'" || char === '"') {
			const before = command.slice(0, at);
			const code = OPENS_CODE.test(before);
			const program = COMMAND_WORD.test(before);
			let end = at + 1;
			let depth = 0;
			while (end < command.length) {
				const inner = command[end];
				if (inner === "\\" && char === '"') end++;
				else if (char === '"' && inner === "$" && command[end + 1] === "(") depth++;
				else if (depth > 0 && inner === ")") depth--;
				else if (inner === char && depth === 0) break;
				end++;
			}
			const body = command.slice(at + 1, end);
			// The quote marks of data become `_`: a quote is a boundary of `OPAQUE_RUNNER_PATTERN` (`bash -c "…"`), and `rg "x" ./dir` has none.
			// A quoted program name is the program itself: unquoted, so `"./x.sh"` reads as `./x.sh`.
			if (program) out += body;
			else out += code ? command.slice(at, end + 1) : `_${blank(body, char === '"')}${end < command.length ? "_" : ""}`;
			at = end + 1;
		} else {
			out += char;
			at++;
		}
	}
	return out;
}

/** The quoted text with every character a space, but the content of `$(…)` and `` `…` `` in double quotes (they run). */
function blank(body: string, keepSubstitutions: boolean): string {
	if (!keepSubstitutions) return " ".repeat(body.length);
	let out = "";
	let depth = 0;
	let backtick = false;
	for (let at = 0; at < body.length; at++) {
		const char = body[at];
		if (char === "`") backtick = !backtick;
		if (char === "$" && body[at + 1] === "(") depth++;
		out += depth > 0 || backtick || char === "$" || char === "`" ? char : " ";
		if (depth > 0 && char === ")") depth--;
	}
	return out;
}

/** Whether `command` runs a package script, `make`, a shell script file or a program path (`OPAQUE_RUNNER_PATTERN`) outside quoted data. */
export const opaqueRunner = (command: string): boolean => OPAQUE_RUNNER_PATTERN.test(blankData(command));

/** A formatter run (`yarn oxfmt`, `npx prettier`, `node_modules/.bin/oxfmt`): it rewrites the files it is given, which no write parse names. */
const FORMATTER_PATTERN =
	/(?:^|[\r\n;&|(]\s*)(?:(?:[A-Za-z_]\w*=\S*|env|time|nohup|command|exec)\s+)*(?:(?:yarn|npx|pnpm|bun)\s+(?:exec\s+)?)?(?:\S*\/)?(?:oxfmt|prettier)\b/;

/** Whether `command` runs a formatter (`FORMATTER_PATTERN`) outside quoted data. */
export const formatterRun = (command: string): boolean => FORMATTER_PATTERN.test(blankData(command));
/** The question asked before an opaque runner starts while another agent holds a reservation (`held` names the holder and path). */
const OPAQUE_RUNNER_ASK = (held: string): string =>
	`This command runs a script or program whose writes cannot be checked against reservations, and another agent holds one: it may change a reserved file. ${held}`;

/**
 * The ask for an opaque runner while `holders` hold reservations. A yes for the session covers later runs while the same
 * holders hold them: the grant is keyed by the whole set, so a holder it did not cover asks again.
 */
export const opaqueRunnerAsk = ({ holders, text }: { holders: readonly string[]; text: string }) => {
	const names = [...new Set(holders)].sort().join(", ");
	return {
		ask: OPAQUE_RUNNER_ASK(text),
		askReason: "reservation.runner" as const,
		askGrant: {
			key: names,
			label: `scripts while ${names} ${holders.length === 1 ? "holds" : "hold"} reservations`,
			reason: "reservation.runner" as const,
		},
	};
};

/** A formatter run over the whole repository while reservations are held: it rewrites files outside them. */
export const REPO_WIDE_FORMAT_HELD =
	"This command was not run: it formats the whole repository while reservations are held, which rewrites files other agents or sessions are changing. Instead: format only the files you changed with `yarn oxfmt <files>`; `yarn oxfmt --check` and `yarn run format:check` still run.";
