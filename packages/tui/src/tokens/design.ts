/**
 * Design tokens (glyphs, lights, tone marks, motion) have one owner, `@octocodeai/octocode-common/terminal-colors`: the
 * emoji-marks switch and the ASCII fallback set there reach this terminal and the theme alike.
 */
export {
	ELLIPSIS,
	GLYPH,
	LIGHT_GLYPH,
	MOTION,
	SEPARATOR,
	SPINNER,
	setEmojiMarks,
	settle,
	titleMark,
	TONE,
	type UiState,
} from "@octocodeai/octocode-common/terminal-colors";
