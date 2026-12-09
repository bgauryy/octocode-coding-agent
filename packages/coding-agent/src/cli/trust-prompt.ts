import type { SettingsManager } from "../core/settings-manager.ts";
import {
	folderTrustView,
	worktreeTrustView,
	type TrustChoice,
	type TrustPromptInput,
} from "../octocode/trust/prompt-view.ts";
import { chooseOne, terminalIO, type PromptIO } from "./plain-prompt.ts";
import { onStartupScreen } from "./startup-screen.ts";

/**
 * The questions the startup gate asks the user, before any session exists. The gate (`main/trust-gate.ts`) owns what the
 * answers mean (a grant, a recorded refusal, nothing); this module only shows the question and returns the choice.
 * Nothing here reads a project file: the file names come from the gate. The wording and rows are the trust views'
 * (`octocode/trust/prompt-view.ts`), drawn by the Rust client's pre-session mode (`startup-screen.ts`), or asked as plain
 * terminal lines where there is no screen to draw on.
 */

export type { TrustChoice, TrustPromptInput };

/** Asks whether to trust the folder (or its parent or grandparent); Enter, `q` and a closed terminal are "not-now". Records nothing itself. */
export async function showFolderTrustPrompt(
	settingsManager: SettingsManager,
	input: TrustPromptInput,
	io?: PromptIO,
): Promise<TrustChoice> {
	if (io === undefined) {
		const asked = await onStartupScreen(settingsManager, input.path, (screen) => screen.trust(input));
		if (asked) return asked.value;
	}
	const view = folderTrustView(input);
	const choice = await chooseOne(io ?? terminalIO, {
		title: view.title,
		body: [view.subject, ...view.body],
		detail: [view.detail, view.footnote].filter(Boolean).join("\n"),
		rows: view.rows,
	});
	return choice ?? "not-now";
}

/** "Trust new worktree <path> (from <repo>)?", asked once when Octocode creates a worktree; Enter, `q` and a closed terminal are no. */
export async function confirmWorktreeTrust(
	settingsManager: SettingsManager,
	input: { path: string; from: string; originTrusted?: boolean },
	io?: PromptIO,
): Promise<boolean> {
	const view = worktreeTrustView(input);
	if (io === undefined) {
		const asked = await onStartupScreen(settingsManager, input.from, (screen) =>
			screen.confirm(view.title, view.body.join("\n\n")),
		);
		if (asked) return asked.value;
	}
	return (await chooseOne(io ?? terminalIO, { title: view.title, body: view.body, rows: view.rows })) ?? false;
}
