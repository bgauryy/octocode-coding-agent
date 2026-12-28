/**
 * The next-step hint of a finished command (`core/command-next-steps.ts`): one line under its result, such as
 * `/jobs kill <id>  stop one`. A command that showed a warning or an error gets none: that notice already says what to
 * do, and a hint for the success path beside it misleads.
 */

import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { nextStepFor } from "../../core/command-next-steps.ts";
import type { PromptOptions } from "../../core/agent-session/types.ts";
import { parseSlashCommand } from "../../core/slash-commands.ts";
import type { Bridge } from "./bridge.ts";

/** Runs built-in `name` and adds its hint to the result it answers with; one that only opened something has none. */
export async function withNextStep(
	bridge: Bridge,
	name: string,
	args: string,
	run: () => Promise<TerminalSubmitOutcome>,
): Promise<TerminalSubmitOutcome> {
	const problems = bridge.problems;
	const outcome = await run();
	const step = nextStepFor(name, args);
	if (!step || bridge.problems !== problems) return outcome;
	const [command, verb] = step;
	if (outcome.kind === "ran" && outcome.message)
		return { ...outcome, message: `${outcome.message}\n${command}  ${verb}` };
	// A report with an id is drawn again while it grows, so the hint would come and go.
	if (outcome.kind === "report" && outcome.id === undefined)
		return { ...outcome, markdown: `${outcome.markdown}\n\n\`${command}\` ${verb}` };
	return outcome;
}

/** The `preflightResult` of a typed line: when it was a feature command that succeeded, its hint follows what it showed. */
export function featureNextStep(bridge: Bridge, text: string): NonNullable<PromptOptions["preflightResult"]> {
	const problems = bridge.problems;
	return (disposition, commandFailure) => {
		if (disposition !== "handled" || commandFailure !== undefined || bridge.problems !== problems) return;
		const parsed = parseSlashCommand(text);
		// Input a handler consumed is no command, and extension commands have no entry.
		if (!parsed || !bridge.session.featureHost.getCommand(parsed.name)) return;
		const step = nextStepFor(parsed.name, parsed.args);
		if (step) bridge.notice(step.join("  "));
	};
}
