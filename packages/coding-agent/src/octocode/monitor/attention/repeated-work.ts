import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { FeatureSetup } from "../../../core/features/index.ts";
import { renderPrompt } from "../../../core/prompt-template.ts";
import { MONITOR_DEFAULTS } from "../../../core/settings-schema/monitor.ts";
import { SHELL_TOOLS } from "../../shared/shell-tools.ts";
import { clip } from "../../shared/text.ts";
import { attend } from "./attend.ts";

/**
 * Repeated work: when the same command shape runs `monitor.repeatedWorkCalls` times in the session's context, the model
 * gets one note to weigh a reusable capability (a memory procedure, a script, a saved codemode block, a skill or an MCP
 * tool) and propose it to the user. Deterministic and free: it reads the context the turn already holds. Each shape is
 * noted once per session, and at most `MAX_NOTES` shapes are, so a long session is not nagged.
 */
export const REPEATED_WORK_TYPE = "octocode-repeated-work";
const MAX_NOTES = 2;
const SHAPE_WORDS = 4;
/** Programs whose repeats are ordinary reading and bookkeeping, not a procedure worth saving. */
const ROUTINE = new Set(
	"cat sed rg grep ls head tail wc echo cd find fd jq pwd which ps pgrep kill pkill git gh stat date sleep true test printf command".split(
		" ",
	),
);
/** Test, lint, format, typecheck and build runners: the dev loop, matched on the shape (direct, or through a package manager). */
const ROUTINE_LOOP = new RegExp(
	[
		String.raw`\b(?:vitest|jest|mocha|pytest|tsc|oxlint|eslint|biome|oxfmt|prettier|ruff|mypy)\b`,
		String.raw`^(?:npm|yarn|pnpm|bun)(?: run| exec)? (?:test|lint|check|build|format|typecheck)\b`,
		String.raw`^cargo (?:test|check|clippy|build)\b`,
		String.raw`^go (?:test|vet|build)\b`,
	].join("|"),
);
/** Programs with subcommands: the shape keeps the subcommand, not what follows it. */
const SUBCOMMANDS = new Set("npm yarn pnpm npx bun docker kubectl gh cargo go uv pip".split(" "));
/** Prefixes that run the command after them; their own simple options (and `nice -n N`) go with them. */
const WRAPPERS = new Set(["sudo", "time", "nohup", "env", "nice"]);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
/** Leading `cd target`, `export ...` or `NAME=value` statements, and an opening subshell paren. */
const LEADING_STATEMENT =
	/^\s*\(?\s*(?:cd\s+(?:'[^']*'|"[^"]*"|\S+)|export\s[^;&]*|[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S)*)\s*(?:&&|;)\s*/;

/** The words of `stage` after leading assignments and wrappers (`sudo`, `time -p`, `nice -n 10`, `env A=1`, `CI=1`). */
function commandWords(stage: string): string[] {
	const words = stage.match(/(?:'[^']*'|"[^"]*"|\S)+/g) ?? [];
	for (;;) {
		const word = words[0] ?? "";
		if (ASSIGNMENT.test(word)) words.shift();
		else if (WRAPPERS.has(word)) {
			words.shift();
			while (words[0]?.startsWith("-")) {
				const flag = words.shift();
				if (word === "nice" && flag === "-n") words.shift();
			}
		} else return words;
	}
}

/**
 * The part of a shell command that stays when its targets change, from the first line only: leading `cd`, `export` and
 * assignment statements, a subshell paren and wrappers are skipped, then the first pipeline stage is read up to a word with a
 * path, quote, expansion or assignment, at most `SHAPE_WORDS` words. A program with subcommands (npm, yarn, pnpm, npx, bun,
 * docker, kubectl, gh, cargo, go, uv, pip, `python -m`) keeps its subcommand (and the script after `run`/`exec`; `yarn
 * workspace NAME` is dropped; `npx -y` loses the flag) plus options that follow directly; any other program keeps only
 * its leading options, so `ssh host ls` is `ssh` and has no shape. Undefined for a routine program, a test, lint, format,
 * typecheck or build loop, or a bare one-word run.
 */
export function workShape(command: string): string | undefined {
	let first = command.split("\n")[0] ?? "";
	for (let next = first.replace(LEADING_STATEMENT, ""); next !== first; next = first.replace(LEADING_STATEMENT, ""))
		first = next;
	const stage = first.replace(/^\s*\(\s*/, "").split(/\s*(?:\|\|?|&&|;)\s*/)[0] ?? "";
	const words = commandWords(stage);
	const program = words[0];
	if (!program || ROUTINE.has(program)) return undefined;
	const plain = (word: string | undefined): word is string => !!word && !/[/'"$`<>=*]/.test(word);
	const python = /^python[\d.]*$/.test(program) && words[1] === "-m";
	const subcommands = SUBCOMMANDS.has(program);
	if (program === "npx" || program === "bunx") while (words[1] === "-y" || words[1] === "--yes") words.splice(1, 1);
	if (program === "yarn" && words[1] === "workspace") words.splice(1, 2);
	const shape = [program];
	let positionals = python
		? 1
		: subcommands
			? 1 + (/^(?:npm|yarn|pnpm|bun)$/.test(program) && /^(?:run|exec)$/.test(words[1] ?? "") ? 1 : 0)
			: 0;
	for (const word of words.slice(1)) {
		const option = word.startsWith("-");
		if (!plain(word) || shape.length === SHAPE_WORDS || (!option && positionals-- <= 0)) break;
		shape.push(word);
	}
	const text = shape.join(" ");
	return shape.length < 2 || ROUTINE_LOOP.test(text) ? undefined : text;
}

interface Repeat {
	shape: string;
	count: number;
	/** The latest raw command; clipped and made safe for the note once, after the scan. */
	example: string;
}

/** The first shape in `messages` run at least `threshold` times and not in `noted`. */
function repeatedShape(
	messages: readonly unknown[],
	threshold: number,
	noted: ReadonlySet<string>,
): Repeat | undefined {
	const seen = new Map<string, Repeat>();
	for (const message of messages) {
		if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (!isRecord(part) || part.type !== "toolCall" || !SHELL_TOOLS.has(String(part.name))) continue;
			const command = isRecord(part.arguments) ? part.arguments.command : undefined;
			const shape = typeof command === "string" ? workShape(command) : undefined;
			if (!shape || noted.has(shape)) continue;
			const repeat = seen.get(shape) ?? { shape, count: 0, example: "" };
			repeat.count++;
			repeat.example = command as string;
			seen.set(shape, repeat);
		}
	}
	const found = [...seen.values()].find((repeat) => repeat.count >= threshold);
	return found && { ...found, example: clip(found.example, 120).replaceAll("`", "'") };
}

/** The shapes already noted in `messages`: a resume does not repeat them. */
function notedIn(messages: readonly unknown[]): string[] {
	return messages.flatMap((message) =>
		isRecord(message) &&
		message.role === "custom" &&
		message.customType === REPEATED_WORK_TYPE &&
		isRecord(message.details) &&
		typeof message.details.shape === "string"
			? [message.details.shape]
			: [],
	);
}

/** The shapes recorded as session entries on the current branch: they outlive the messages a compaction drops. */
function recordedIn(entries: readonly unknown[]): string[] {
	return entries.flatMap((entry) =>
		isRecord(entry) &&
		entry.type === "custom" &&
		entry.customType === REPEATED_WORK_TYPE &&
		isRecord(entry.data) &&
		typeof entry.data.shape === "string"
			? [entry.data.shape]
			: [],
	);
}

/** `monitor.repeatedWorkCalls` as a whole count; 0 turns the rule off. */
const thresholdOf = (api: FeatureSetup): number => {
	const value: unknown = api.settings.get().monitor?.repeatedWorkCalls;
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: MONITOR_DEFAULTS.repeatedWorkCalls;
};

/** Notes repeated work at the end of a main session's turns; the shapes noted survive a compaction and a resume. */
export function registerRepeatedWork(api: FeatureSetup): void {
	let session: string | undefined;
	const noted = new Set<string>();
	api.bus.on("turn_end", async (event, ctx) => {
		const threshold = thresholdOf(api);
		if (threshold === 0) return;
		const current = ctx.sessionManager.getSessionId();
		if (current !== session) {
			session = current;
			noted.clear();
		}
		for (const shape of recordedIn(ctx.sessionManager.getBranch())) noted.add(shape);
		if (noted.size >= MAX_NOTES) return;
		const messages = event.context.contextEntries.flatMap((entry) => entry.messages);
		for (const shape of notedIn(messages)) noted.add(shape);
		if (noted.size >= MAX_NOTES) return;
		const repeat = repeatedShape(messages, threshold, noted);
		if (!repeat) return;
		noted.add(repeat.shape);
		api.session.appendEntry(REPEATED_WORK_TYPE, { shape: repeat.shape });
		await attend(
			api,
			{ rule: "repeated-work", value: repeat.count, threshold },
			{
				customType: REPEATED_WORK_TYPE,
				content: renderPrompt("notices/monitor/repeated-work.md", { ...repeat }),
				details: { shape: repeat.shape, count: repeat.count },
			},
			{ how: "note" },
		);
	});
}
