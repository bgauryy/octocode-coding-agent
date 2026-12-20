import { type MarkTheme, stateLight, type UiState } from "../../../theme/status.ts";

/**
 * The light as drawn: the state's own circle in its light colour, by the one owner (`stateLight`), so an agent row, a
 * work row, the footer and a tool row show the same state the same way. A working agent's light steps up the green ramp
 * on the panel's repaints; it holds solid green in reduced motion.
 */
export function paintAgentLight(theme: MarkTheme, state: UiState, now: number, staticMarks = false): string {
	return stateLight(theme, state, { now, ...(staticMarks ? { reducedMotion: true } : {}) });
}
