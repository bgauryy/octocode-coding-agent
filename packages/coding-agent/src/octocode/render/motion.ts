import { type MarkTheme, stateLight, type UiState } from "../../theme/status.ts";
import type { Phase } from "./types.ts";

/** The design state of a tool row's phase: the one map from what a row knows to the shared marks. */
export function uiStateOf(phase: Phase): UiState {
	return phase === "error" ? "failed" : phase;
}

/** The row's mark: its still state light (`◐` while running, since tool rows tick once a second rather than at 120ms spinner pace). */
export function rowMark(theme: MarkTheme, ui: UiState): string {
	return stateLight(theme, ui, { now: 0 });
}
