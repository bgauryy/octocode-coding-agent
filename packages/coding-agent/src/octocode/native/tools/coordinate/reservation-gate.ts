import { isChangeTool } from "../../../../core/tools/tool-names.ts";
import type { FeatureContext, FeatureSetup, ToolCallEvent } from "../../../../core/features/index.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { GateVerdict } from "../../../permission/judge.ts";
import { toolEffect } from "../../../permission/tool-effects.ts";
import { reservationPath } from "../../../shared/home.ts";
import { singleFileEdit } from "../../../shared/edit-input.ts";
import type { ShellParse } from "../../../shared/shell-commands.ts";
import { optionalString } from "../../../shared/util.ts";
import { confineNode } from "../../../team/node-confine.ts";
import { onlyAllowedReaders, pathScopable, refusedStage, unscopableStage } from "../../../team/reservation-readers.ts";
import type { Team } from "../../../team/session.ts";
import {
	formatterRun,
	INTERPRETER_HELD,
	NOT_CHECKED_HELD,
	opaqueRunner,
	opaqueRunnerAsk,
	POWERSHELL_HELD,
} from "../../../team/tools/held-text.ts";
import { globReservation, lineReservation, namedReservation } from "../../../team/tools/named-reservation.ts";

/** What the reservation gate reads about a shell command; each is wired by `index.ts` from the permission layer. */
export interface GateOptions {
	/** The paths a bash command writes, as far as a parse can name them. */
	shellWrites?: (command: string) => Promise<string[]>;
	/** Whether a shell command (bash, or PowerShell when `shell` says so) only reads; unset: none is. */
	shellReadOnly?: (command: string, shell?: "bash" | "powershell") => boolean;
	/** The simple commands of a bash command line wherever they run; unset: a tokenizer reads the line, and a parse that fails refuses any command naming an interpreter. */
	shellCommands?: ShellParse;
	/** Shell text with here-document data removed; unset: check all raw words conservatively. */
	shellGlobSource?: (command: string) => string;
}

/** The tool-call gate that enforces peers' reservations; `markConfined` notes a Node command rewritten to run confined. */
export function createReservationGate(
	api: FeatureSetup,
	team: Team,
	options: GateOptions,
	markConfined: (toolCallId: string) => void,
): (event: ToolCallEvent, ctx: FeatureContext) => Promise<GateVerdict | undefined> {
	// Reservations are enforced where the edit happens, so a model that forgot to check cannot overwrite a peer's file with
	// the edit tools, or with a `bash` command whose parse names the path it writes (redirect, `tee`, `rm`, `mv`, `cp`, `sed -i`…).
	// A command whose targets the parse cannot name (`> $FILE`, a script an interpreter runs, `git checkout .`) is not checked.
	// The `file` and `edit` tools check each of their queries themselves (one held path fails one change, not the whole batch); this covers `bash` and every other tool that declares its writes,
	// Pi's single-file `edit` (`{path}`, as an extension registers it) included.
	// A `..` after a symlink stays in the path (`reservationPath`): the shell reads it past the link, not before it.
	const refusal = (file: string, cwd: string) => team.reservation(reservationPath(cwd, file), file);
	const fileReservation = (absolute: string, display: string) => team.reservation(absolute, display);
	const treeReservation = (absolute: string, display: string) => team.reservation(absolute, display, "tree");
	const globSource = (command: string) => options.shellGlobSource?.(command) ?? command;
	// Only the native registration checks each query itself: an extension that replaces `edit` or `file` (user registrations
	// win over native ones) is gated here on every path its call names.
	const checksOwnQueries = (name: string) => {
		if (!isChangeTool(name)) return false;
		const registered = api.tools.getAll().find((tool) => tool.name === name);
		return !registered || registered.sourceInfo.owner === "native";
	};
	const reservationGate = async (event: ToolCallEvent, ctx: FeatureContext): Promise<GateVerdict | undefined> => {
		if (checksOwnQueries(event.toolName) && !singleFileEdit(event.input)) return undefined;
		const input: Record<string, unknown> = isRecord(event.input) ? { ...event.input } : {};
		// No parse names the paths a PowerShell command writes: while another agent holds a reservation, only one that reads runs.
		if (event.toolName === "powershell" || (event.toolName === "bash" && input.type === "powershell")) {
			if (options.shellReadOnly?.(optionalString(input.command) ?? "", "powershell")) return undefined;
			const reason = team.reservation(undefined, "");
			return reason ? { block: true, reason: `${POWERSHELL_HELD} ${reason}` } : undefined;
		}
		let command = event.toolName === "bash" ? optionalString(input.command) : undefined;
		const formatRefusal = command === undefined ? undefined : team.repoWideFormatRefusal(command);
		if (formatRefusal) return { block: true, reason: formatRefusal };
		// The same rule for inline interpreter code (`python3 -c`, `node -e`, a heredoc fed to `python -`): its writes are not named
		// either, except for Node under `--permission`, whose runtime refuses them (`interpreterRefusal`); a `node` that lacks
		// only those flags gets them (`confineNode`), and its result says so. Runs only while a reservation is held: the parse is then worth its cost.
		// Inline code is held back only when its text names a reserved path (`namedReservation`): code that names none cannot reach one.
		// A command that is no interpreter run but cannot be read either (a script, a computed word or glob, a wrapper) follows the
		// same rule: it is held back only when a word of the line names a reserved path or a glob of it matches one (`lineReservation`).
		const held = command === undefined ? undefined : team.reservation(undefined, "");
		if (command !== undefined && held && !options.shellReadOnly?.(command)) {
			const parse = options.shellCommands;
			const verdict = await confineNode(command, process.env, async (text) =>
				parse ? ((await parse(text)) ?? null) : undefined,
			);
			const refusedRun = verdict && "refusal" in verdict ? verdict : undefined;
			// A refusal that is no interpreter run holds the line back; so does one beside an inline run (`env PATH=/tmp/x node -e …`)
			// that names no reserved path, which would otherwise run unconfined.
			const unchecked = refusedRun && (!refusedRun.refusal.interpreter ? refusedRun.refusal : refusedRun.unchecked);
			const named =
				refusedRun?.refusal.interpreter || !refusedRun
					? namedReservation(command, ctx.cwd, fileReservation)
					: undefined;
			if (unchecked && !(named && refusedRun?.refusal.interpreter)) {
				// A line of readers with no write form runs even with a computed word (`rg foo "$dir"`), but still meets the
				// write check below: a redirection on a group or loop (`{ cat "$f"; } > held`) is not part of the reader parse.
				const parsed = parse ? await parse(command) : undefined;
				if (!onlyAllowedReaders(parsed)) {
					if (!pathScopable(parsed)) {
						const stage = NOT_CHECKED_HELD(unscopableStage(parsed) ?? refusedStage(parsed) ?? unchecked);
						return { block: true, reason: `${stage} ${held}` };
					}
					const scoped = await lineReservation(command, ctx.cwd, fileReservation, treeReservation, globSource(command));
					if (scoped) {
						const stage = NOT_CHECKED_HELD(refusedStage(parsed) ?? unchecked);
						return { block: true, reason: `${stage} ${scoped}` };
					}
				}
			}
			if (verdict && "refusal" in verdict && named)
				return { block: true, reason: `${INTERPRETER_HELD(verdict.refusal)} ${named}` };
			if (verdict && !("refusal" in verdict) && named && isRecord(event.input)) {
				command = verdict.command;
				event.input.command = command;
				markConfined(event.toolCallId);
			}
		}
		// A formatter rewrites the files it is given (`yarn oxfmt <files>`): held back when one is reserved, else it runs.
		if (command !== undefined && held && formatterRun(command)) {
			const formatted = await lineReservation(command, ctx.cwd, fileReservation, treeReservation, globSource(command));
			if (formatted) return { block: true, reason: formatted };
		}
		const outside =
			command !== undefined && held && opaqueRunner(command) && !options.shellReadOnly?.(command)
				? team.outsideReservation()
				: undefined;
		if (outside) return opaqueRunnerAsk(outside);
		// Any other tool: the files its declared effect names (Pi's `write` and `edit` from an extension, a native writer).
		const files =
			command !== undefined
				? ((await options.shellWrites?.(command)) ?? [])
				: (toolEffect(event.toolName)?.changes?.(input) ?? []).map((change) => change.path);
		for (const file of files) {
			const reason = refusal(file, ctx.cwd);
			if (reason) return { block: true, reason };
		}
		// A glob the parse does not place as a write target (`rm -r h?ld`) is checked against what it matches now, on any line that may write.
		// A line of readers only reads what its globs match (`rg x held/*.ts`), so only a match its reader would take as an option
		// (`--pre=x`) is held back; that holds for a read-only line too.
		if (command !== undefined && held) {
			const readers =
				!!options.shellReadOnly?.(command) ||
				(options.shellCommands ? onlyAllowedReaders(await options.shellCommands(command)) : false);
			const reason = await globReservation(globSource(command), ctx.cwd, fileReservation, treeReservation, readers);
			if (reason) return { block: true, reason };
		}
		return undefined;
	};
	return reservationGate;
}
