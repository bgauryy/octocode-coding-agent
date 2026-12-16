import { planBash } from "@octocodeai/octocode-ai";
import { RESULT_DEFAULT_LINES } from "../../../utils/output-budget.ts";
import { SETTINGS_DEFAULTS } from "../../settings-defaults.ts";

/** What one foreground bash result may put into the model's context: the bash default (12 KB, 500 lines; see `output-budget.ts`). */
export const BASH_MAX_BYTES = SETTINGS_DEFAULTS.bashOutputMaxBytes;
export const BASH_MAX_LINES = RESULT_DEFAULT_LINES;

export interface BashBudget {
	maxBytes: number;
	maxLines: number;
}

/**
 * The limits of one call, decided by the Rust `bash-plan`. `maxBytes` is the `bashOutputMaxBytes` setting; the line
 * limit scales with it. `maxOutputTokens` can only lower the budget for the call: the user's setting is the ceiling.
 * The full output is saved either way and the result header names its file. A value that is not a number is ignored.
 */
export function bashBudget(maxBytes = BASH_MAX_BYTES, maxOutputTokens?: number): BashBudget {
	const { maxBytes: bytes, maxLines } = planBash<"budget">({
		op: "budget",
		maxBytes,
		maxOutputTokens,
		defaultBytes: BASH_MAX_BYTES,
		defaultLines: BASH_MAX_LINES,
	});
	return { maxBytes: bytes, maxLines };
}
