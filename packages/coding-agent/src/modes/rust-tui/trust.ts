/**
 * The folder-trust question in the client (`crates/octocode-tui/WIRE.md` §4.7 `trust`): what
 * `runtime.folderAdmission.ask` asks before a running session moves into a folder nobody has decided on. The rows are
 * the Node prompt's own (`folderTrustView`).
 */

import { TERMINAL_TRUST_CHOICES } from "@octocodeai/octocode-contracts";
import {
	folderTrustView,
	type TrustChoice,
	type TrustPromptInput,
} from "../interactive/components/folder-trust-prompt.ts";
import { askDialog, type DialogPorts } from "./dialog.ts";

/** Enter is inert this long after the question appears, as in the Node prompt (`TrustPromptComponent`). */
const TRUST_ARM_DELAY_MS = 300;

const isChoice = (value: string): value is TrustChoice => (TERMINAL_TRUST_CHOICES as readonly string[]).includes(value);

/** Asks the client; anything but one of the offered rows (a cancel, the client leaving) is `not-now`. */
export function askFolderTrust(ports: DialogPorts, input: TrustPromptInput): Promise<TrustChoice> {
	const view = folderTrustView(input);
	const offered = new Set<string>(view.rows.map((row) => row.value));
	return askDialog<TrustChoice>(
		ports,
		{ method: "trust", ...view, armDelayMs: TRUST_ARM_DELAY_MS },
		(answer) => ("value" in answer && offered.has(answer.value) && isChoice(answer.value) ? answer.value : "not-now"),
		"not-now",
	);
}
