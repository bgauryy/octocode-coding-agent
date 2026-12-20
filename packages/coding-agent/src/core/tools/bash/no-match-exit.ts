/**
 * POSIX search tools (`rg`, `grep`, `git grep`, `pgrep`, `lsof`) use exit status:
 *   - `0`: at least one match was selected
 *   - `1`: zero matches were selected and no error occurred
 *   - `>= 2` (or `128` for `git grep`): an actual CLI, regex, or I/O error occurred
 *
 * Treating exit `1` with `0` output bytes as `isError: true` falsely renders empty searches as
 * `✗ ... Error: exit 1 · no output` and records false failure signals.
 *
 * Conservatism invariants:
 *   1. Only `exitCode === 1` with `totalBytes === 0` (neither stdout nor stderr emitted a byte) qualifies.
 *   2. Any redirection on the search stage itself (`>`, `2>`, `&>`, `<`) disqualifies it so redirected
 *      matches (`rg foo > out.txt`) or silenced stderr (`lsof ... 2>/dev/null`) cannot mask output.
 *   3. Quiet boolean-predicate flags (`-q`, `--quiet`, `--silent`) keep `isError: true` because callers
 *      use `rg -q pattern file` to assert presence.
 *   4. Multi-command chains only allow leading `cd` steps (`cd dir && rg ...`), and pipelines (`cmd | rg ...`)
 *      are allowed only when the caller verified via `PIPESTATUS` (`allowPipeline: true`) that every
 *      upstream stage exited `0` (or `141` SIGPIPE).
 */

const GREP_FAMILY = new Set([
	"rg",
	"ripgrep",
	"grep",
	"egrep",
	"fgrep",
	"zgrep",
	"bzgrep",
	"xzgrep",
	"ugrep",
	"ug",
	"ag",
	"ack",
]);

const OTHER_NO_MATCH_TOOLS = new Set(["pgrep", "lsof"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);
const GIT_BOOL_FLAGS = new Set(["--no-pager", "-p", "--paginate", "--bare", "--no-optional-locks"]);

export interface NoMatchExitCheck {
	command: string;
	exitCode: number | null | undefined;
	totalBytes: number | undefined;
	/** True only when `PIPESTATUS` proved every upstream pipeline stage exited `0` or `SIGPIPE`. */
	allowPipeline?: boolean;
}

/** Split `source` on unquoted `&&` or `|`, rejecting unsupported shell control operators or unterminated quotes. */
function splitTopLevel(
	source: string,
	allowPipeline: boolean,
): { cdSegments: string[]; pipelineStages: string[] } | undefined {
	const trimmed = source.trim();
	if (!trimmed) return undefined;

	const andSegments: string[] = [];
	let quote: "'" | '"' | "" = "";
	let start = 0;

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (quote === "'") {
			if (ch === "'") quote = "";
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				i += 1;
				if (i >= trimmed.length) return undefined;
				continue;
			}
			if (ch === "`" || (ch === "$" && trimmed[i + 1] === "(")) return undefined;
			if (ch === '"') quote = "";
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "\\") {
			i += 1;
			if (i >= trimmed.length) return undefined;
			continue;
		}
		// Reject command substitutions, subshells, braces, semicolons, newlines, background `&`, and `||`.
		if (
			ch === "`" ||
			ch === ";" ||
			ch === "\n" ||
			ch === "\r" ||
			ch === "(" ||
			ch === ")" ||
			ch === "{" ||
			ch === "}"
		) {
			return undefined;
		}
		if (ch === "$" && trimmed[i + 1] === "(") return undefined;
		if (ch === "&") {
			if (trimmed[i + 1] === "&") {
				const seg = trimmed.slice(start, i).trim();
				if (!seg) return undefined;
				andSegments.push(seg);
				i += 1;
				start = i + 1;
				continue;
			}
			// Allow fd duplication (`2>&1`, `>&2`, `<&0`) inside upstream pipeline stages; reject background `&` or `&>`.
			if (i > start && (trimmed[i - 1] === ">" || trimmed[i - 1] === "<") && /^\d/.test(trimmed[i + 1] ?? "")) {
				continue;
			}
			return undefined;
		}
		if (ch === "|" && trimmed[i + 1] === "|") return undefined;
	}
	if (quote !== "") return undefined;
	const tail = trimmed.slice(start).trim();
	if (!tail) return undefined;
	andSegments.push(tail);

	const cdSegments = andSegments.slice(0, -1);
	const lastSegment = andSegments.at(-1);
	if (!lastSegment) return undefined;

	// Split `lastSegment` on unquoted `|` (or `|&`).
	const pipelineStages: string[] = [];
	let stageStart = 0;
	for (let i = 0; i < lastSegment.length; i++) {
		const ch = lastSegment[i];
		if (quote === "'") {
			if (ch === "'") quote = "";
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (ch === '"') quote = "";
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "|") {
			if (!allowPipeline) return undefined;
			const stage = lastSegment.slice(stageStart, i).trim();
			if (!stage) return undefined;
			pipelineStages.push(stage);
			if (lastSegment[i + 1] === "&") i += 1;
			stageStart = i + 1;
		}
	}
	const finalStage = lastSegment.slice(stageStart).trim();
	if (!finalStage) return undefined;
	pipelineStages.push(finalStage);
	return { cdSegments, pipelineStages };
}

/** Tokenize a single simple command stage, returning `undefined` if it contains redirections or globs that alter semantics. */
function tokenizeSimpleStage(stage: string): string[] | undefined {
	const words: string[] = [];
	let current: string | undefined;
	let quote: "'" | '"' | "" = "";

	for (let i = 0; i < stage.length; i++) {
		const ch = stage[i];
		if (quote === "'") {
			if (ch === "'") quote = "";
			else current = (current ?? "") + ch;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				const next = stage[i + 1];
				if (next === undefined) return undefined;
				current = (current ?? "") + (next === '"' || next === "\\" ? next : `\\${next}`);
				i += 1;
				continue;
			}
			if (ch === '"') quote = "";
			else current = (current ?? "") + ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current = current ?? "";
			continue;
		}
		if (ch === "\\") {
			const next = stage[i + 1];
			if (next === undefined) return undefined;
			current = (current ?? "") + next;
			i += 1;
			continue;
		}
		if (ch === " " || ch === "\t") {
			if (current !== undefined) {
				words.push(current);
				current = undefined;
			}
			continue;
		}
		// Any redirection (`>`, `<`) on this stage disqualifies it (`rg foo > file` has 0 stdout bytes even on matches).
		if (ch === ">" || ch === "<" || ch === "|" || ch === "&") return undefined;
		current = (current ?? "") + ch;
	}
	if (quote !== "") return undefined;
	if (current !== undefined) words.push(current);
	return words.length > 0 ? words : undefined;
}

function isSimpleCd(segment: string): boolean {
	const words = tokenizeSimpleStage(segment);
	if (!words) return false;
	let idx = 0;
	if (words[idx] === "builtin" || words[idx] === "command") idx += 1;
	return words[idx] === "cd" && words.length - idx <= 3;
}

function hasQuietFlag(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (arg === "--quiet" || arg === "--silent") return true;
		if (/^-[A-Za-z]+$/.test(arg) && arg.includes("q")) return true;
	}
	return false;
}

function isSearchCommandWords(words: readonly string[]): boolean {
	let idx = 0;
	while (idx < words.length && ASSIGNMENT.test(words[idx])) idx += 1;
	while (idx < words.length && (words[idx] === "env" || words[idx] === "command")) {
		const wrapper = words[idx];
		idx += 1;
		if (wrapper === "env") {
			while (idx < words.length && ASSIGNMENT.test(words[idx])) idx += 1;
		}
		// Reject `command -v` / `command -V` (existence lookup where exit 1 means missing binary).
		if (wrapper === "command" && words[idx]?.startsWith("-")) return false;
		if (wrapper === "env" && words[idx]?.startsWith("-")) return false;
	}
	const rawExe = words[idx];
	if (!rawExe) return false;
	const exe = rawExe.split("/").at(-1);
	if (!exe) return false;
	const args = words.slice(idx + 1);

	if (GREP_FAMILY.has(exe) || OTHER_NO_MATCH_TOOLS.has(exe)) {
		return !hasQuietFlag(args);
	}
	if (exe === "git") {
		let g = 0;
		while (g < args.length) {
			const token = args[g];
			if (GIT_VALUE_FLAGS.has(token)) {
				g += 2;
				continue;
			}
			if (
				token.startsWith("--git-dir=") ||
				token.startsWith("--work-tree=") ||
				token.startsWith("--namespace=") ||
				GIT_BOOL_FLAGS.has(token)
			) {
				g += 1;
				continue;
			}
			break;
		}
		if (args[g] !== "grep") return false;
		return !hasQuietFlag(args.slice(g + 1));
	}
	return false;
}

export function isBenignNoMatchExit({
	command,
	exitCode,
	totalBytes,
	allowPipeline = false,
}: NoMatchExitCheck): boolean {
	if (exitCode !== 1 || totalBytes !== 0) return false;
	const parsed = splitTopLevel(command, allowPipeline);
	if (!parsed) return false;
	if (!parsed.cdSegments.every(isSimpleCd)) return false;
	const lastStage = parsed.pipelineStages.at(-1);
	if (!lastStage) return false;
	const words = tokenizeSimpleStage(lastStage);
	if (!words) return false;
	return isSearchCommandWords(words);
}
