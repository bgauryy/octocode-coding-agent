import { type MarkTheme, stateLight, type UiState } from "../../theme/status.ts";
import type { Phase } from "./types.ts";

/** The design state of a tool row's phase: the one map from what a row knows to the shared marks. */
export function uiStateOf(phase: Phase): UiState {
	return phase === "error" ? "failed" : phase;
}

/** The row's mark: its state light, drawn by the one owner (`stateLight`). */
export function rowMark(theme: MarkTheme, ui: UiState): string {
	return stateLight(theme, ui);
}
