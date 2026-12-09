import { TrustPromptComponent } from "./trust-prompt.ts";
import {
	folderTrustView,
	worktreeTrustView,
	type TrustChoice,
	type TrustPromptInput,
} from "../../../../octocode/trust/prompt-view.ts";

export { type TrustChoice, type TrustPromptInput };

/**
 * The trust question for a folder nobody has decided on, shown before any session, model call or project file read
 * (rows and wording: `folderTrustView`). `Not now` comes first and starts selected, so a bare Enter grants nothing.
 */
export function folderTrustPrompt(
	input: TrustPromptInput,
	done: (choice: TrustChoice) => void,
	home?: string,
	armDelayMs?: number,
): TrustPromptComponent<TrustChoice> {
	return new TrustPromptComponent<TrustChoice>({
		...folderTrustView(input, home),
		onChoose: done,
		onCancel: () => done("not-now"),
		...(armDelayMs === undefined ? {} : { armDelayMs }),
	});
}

/** The worktree question (`worktreeTrustView`) on the prompt component. */
export function worktreeTrustPrompt(
	input: { path: string; from: string; originTrusted?: boolean },
	done: (trust: boolean) => void,
	home?: string,
	armDelayMs?: number,
): TrustPromptComponent<boolean> {
	return new TrustPromptComponent<boolean>({
		...worktreeTrustView(input, home),
		onChoose: done,
		onCancel: () => done(false),
		...(armDelayMs === undefined ? {} : { armDelayMs }),
	});
}
