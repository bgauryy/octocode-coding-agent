import {
	animationClock,
	type Color,
	GLYPH,
	LIGHT_GLYPH,
	MOTION,
	mixColors,
	rgbColor,
	SPINNER,
	settle,
	type UiState,
} from "@octocodeai/octocode-common/terminal-colors";
import type { ThemeColor } from "./theme-tokens.ts";

export type { UiState };

/**
 * The single state → colour token table (`crates/octocode-tui/src/theme/state.rs`): every surface (state light,
 * outcome mark, badge, tool header, agent row) resolves its state colour here.
 */
export const STATE_COLOR = {
	pending: "dim",
	running: "running",
	waiting: "warning",
	done: "success",
	failed: "error",
	stopped: "muted",
} as const satisfies Readonly<Record<UiState, ThemeColor>>;

/** Peak mix toward the bright settle/flare endpoint (`crates/octocode-tui/src/theme/effects.rs`). */
const RAMP_REACH = 0.78;

/** What a surface needs to draw a state's light. */
export interface LightOptions {
	/** Frame time (default: the animation clock's frame time). */
	now?: number;
	/** When the state was entered: `done` settles and `failed` flares once over `MOTION.flashMs` after it. */
	since?: number;
	/** Override the global reduced-motion flag. */
	reducedMotion?: boolean;
}

/** One light as data: the glyph, its colour role, and how far toward its flash endpoint it is drawn (0 = role colour). */
export interface Light {
	glyph: string;
	color: ThemeColor;
	/** 0..1 flash amount: fresh `done` and `failed` lights settle from 1 to 0 over `MOTION.flashMs`. */
	ramp: number;
}

/**
 * The one owner of a state's light (`crates/octocode-tui/src/theme/state.rs` + `effects.rs`). A running light steps
 * `SPINNER.phase` (`◐ ◓ ◑ ◒`) every `MOTION.spinnerMs` (120 ms) in `running` (reduced motion: still `◐`); a `done`
 * light settles from bright green and a `failed` light flares from bright error once over `MOTION.flashMs` (450 ms).
 */
export function lightOf(state: UiState, options: LightOptions = {}): Light {
	const color = STATE_COLOR[state];
	const reduced = options.reducedMotion ?? animationClock.isReducedMotion();
	if (reduced) return { glyph: LIGHT_GLYPH[state], color, ramp: 0 };
	if (state === "running") {
		const step =
			Math.floor(Math.max(0, options.now ?? animationClock.frameTime()) / MOTION.spinnerMs) % SPINNER.phase.length;
		return { glyph: SPINNER.phase[step] ?? LIGHT_GLYPH.running, color, ramp: 0 };
	}
	if ((state === "done" || state === "failed") && options.since !== undefined) {
		const now = options.now ?? animationClock.decorationTime();
		return { glyph: LIGHT_GLYPH[state], color, ramp: settle(now, options.since) };
	}
	return { glyph: LIGHT_GLYPH[state], color, ramp: 0 };
}

/** Bright endpoint of the `done` settle (`effects.rs` `BRIGHT_SUCCESS`). */
function brightSuccess(theme: MarkTheme): Color {
	return theme.appearance === "light" ? rgbColor(0, 150, 60) : rgbColor(236, 253, 245);
}

/** Bright endpoint of the `failed` flare (`effects.rs` `BRIGHT_ERROR`). */
function brightError(theme: MarkTheme): Color {
	return theme.appearance === "light" ? rgbColor(180, 20, 20) : rgbColor(254, 242, 242);
}

/** A state's light painted (`lightOf`) in `theme`; a theme without concrete colours draws the role colour. */
export function stateLight(theme: MarkTheme, state: UiState, options: LightOptions = {}): string {
	const { glyph, color, ramp } = lightOf(state, options);
	const toward = state === "failed" ? brightError(theme) : state === "done" ? brightSuccess(theme) : undefined;
	return glow(theme, color, toward, ramp * RAMP_REACH, glyph);
}

/** Whether a light still moves: a running one on the clock, a fresh done/failed one until its 450 ms flash settles. */
export function lightMoves(state: UiState, options: LightOptions = {}): boolean {
	if (options.reducedMotion ?? animationClock.isReducedMotion()) return false;
	if (state === "running") return true;
	if ((state !== "done" && state !== "failed") || options.since === undefined) return false;
	return (options.now ?? Date.now()) - options.since < MOTION.flashMs;
}

/** The colour of an activity light's word: loud only when it asks for the user or reports a failure. */
const ACTIVITY_WORD: Readonly<Partial<Record<UiState, ThemeColor>>> = {
	running: "muted",
	waiting: "warning",
	failed: "error",
};

/**
 * An activity light (`activity` of the application projections: one state of running, waiting, failed or pending, and
 * a word) drawn still: `◐ needs you`, the word in warning or error when it asks for attention, else quiet. `word: false`
 * draws the light alone.
 */
export function activityMark(
	theme: Pick<MarkTheme, "fg" | "getColorMode">,
	shown: { state: UiState; label: string },
	word = true,
): string {
	const light = stateLight(theme, shown.state, { now: 0 });
	return word ? `${light} ${activityWord(theme, shown)}` : light;
}

/** An activity light's word alone, painted as `activityMark` paints it. */
export function activityWord(theme: Pick<MarkTheme, "fg">, shown: { state: UiState; label: string }): string {
	return theme.fg(ACTIVITY_WORD[shown.state] ?? "dim", shown.label);
}

/** A footer status (text and tone as data) painted in the live theme; a status without a tone as written. */
export function paintStatus(
	status: { text: string; tone?: ThemeColor },
	paint: { fg(color: ThemeColor, text: string): string },
): string {
	return status.tone ? paint.fg(status.tone, status.text) : status.text;
}

/** What a mark needs from a theme: token colours, and concrete colours for glows when the theme has them. */
export interface MarkTheme {
	fg(color: ThemeColor, text: string): string;
	style?(text: string, options: { fg?: Color }): string;
	readonly colors?: Readonly<Partial<Record<string, Color>>>;
	readonly appearance?: "dark" | "light";
	/** The theme's colour mode (`none` is NO_COLOR); the light's glyphs are the same in every mode. */
	getColorMode?(): string;
}

export interface MarkOptions {
	/** Frame time (default now). */
	now?: number;
	/** When the state was entered: `done` and `failed` marks glow briefly after it. */
	since?: number;
	/** Draw the state light (`stateLight`) instead of the state's outcome glyph. */
	light?: boolean;
	/** Override the global reduced-motion flag. */
	reducedMotion?: boolean;
}

function concrete(theme: MarkTheme, token: ThemeColor): Color | undefined {
	try {
		return theme.colors?.[token];
	} catch {
		return undefined;
	}
}

/** `text` in `token` mixed toward `toward` by `amount`, or plain `token` when the theme has no concrete colours. */
function glow(theme: MarkTheme, token: ThemeColor, toward: Color | undefined, amount: number, text: string): string {
	const base = concrete(theme, token);
	if (!base || !toward || !theme.style || amount <= 0) return theme.fg(token, text);
	return theme.style(text, { fg: mixColors(base, toward, Math.min(1, amount)) });
}

/**
 * The mark of `state`, painted. With `light` it is the state light. Otherwise it is the state's outcome glyph in its
 * colour; fresh `done` and `failed` marks flash and settle once over `MOTION.flashMs`, every other state is still. In
 * reduced motion every mark is its static glyph in its colour.
 */
export function stateMark(theme: MarkTheme, state: UiState, options: MarkOptions = {}): string {
	if (options.light) return stateLight(theme, state, options);
	const color = STATE_COLOR[state];
	const reduced = options.reducedMotion ?? animationClock.isReducedMotion();
	if ((state !== "done" && state !== "failed") || reduced || options.since === undefined) {
		return theme.fg(color, GLYPH[state]);
	}
	const now = options.now ?? animationClock.decorationTime();
	const left = settle(now, options.since);
	const toward = state === "failed" ? brightError(theme) : brightSuccess(theme);
	return glow(theme, color, toward, RAMP_REACH * left, GLYPH[state]);
}

/** Whether an outcome mark in `state` still moves at `now` (a done/failed flash): its owner subscribes to the clock only while it does. */
export function markMoves(state: UiState, options: MarkOptions = {}): boolean {
	return !options.light && lightMoves(state, options) && (state === "done" || state === "failed");
}

/** The frame interval of a moving outcome mark (the shared 120 ms motion grid). */
export const MARK_FRAME_MS: number = MOTION.spinnerMs;
