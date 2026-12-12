/**
 * Single state machine owning the interactive editor slot (`host.editorContainer`).
 *
 * Selectors (`showSelector`), feature dialogs (`showSelectorDialog`, `showInputDialog`, `showEditorDialog`,
 * `showConfirmDialog`), and non-overlay custom components (`showCustomDialog`) all acquire leases here.
 * Supports synchronous token reservation (eliminating async clobber races), token-scoped terminal blocked status,
 * and a 1-level sub-prompt stack (`stack: true`) so cancelling a child prompt restores the suspended parent in place.
 */

import type { InteractiveModeHost } from "./host.ts";

export type SlotHost = Pick<
	InteractiveModeHost,
	| "activeSelectorDispose"
	| "clearStatusIndicator"
	| "disposeActiveSelector"
	| "editor"
	| "editorContainer"
	| "programStatus"
	| "session"
	| "ui"
	| "uiStore"
>;
