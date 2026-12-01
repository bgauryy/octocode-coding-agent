import {
	animationClock,
	type Color,
	GLYPH,
	LIGHT_GLYPH,
	MOTION,
	mixColors,
	shimmerText,
	rgbColor,
	settle,
	type UiState,
} from "@octocodeai/octocode-common/terminal-colors";
import type { ThemeColor } from "./theme-tokens.ts";

export type { UiState };

/** The colour role of each state: the only place a state picks its colour. */
export const STATE_COLOR = {
	pending: "dim",
	running: "accent",
	waiting: "warning",
	done: "success",
	failed: "error",
	stopped: "error",
} as const satisfies Readonly<Record<UiState, ThemeColor>>;

/**
 * The colour role of each state on the state light (the mark of tool, agent and work rows and of every activity
 * light): green while it works and settled green when done, yellow when it needs the user, red when it failed or was
 * stopped, grey when idle or queued.
 */
export const LIGHT_COLOR = {
	pending: "dim",
	running: "success",
	waiting: "warning",
	done: "success",
	failed: "error",
	stopped: "error",
} as const satisfies Readonly<Record<UiState, ThemeColor>>;

/** Steps of the running light's green ramp, and how far its brightest step sits from `success` toward the glow. */
const RAMP_STEPS = 4;
const RAMP_REACH = 0.55;

/** What a surface needs to draw a state's light. */
export interface LightOptions {
	/** Frame time (default: the animation clock's frame time). */
	now?: number;
	/** When the state was entered: a `done` light settles from bright to its green once after it. */
	since?: number;
}

/** One light as data: the glyph, its colour role, and how far toward the bright green it is drawn (0 = the role colour). */
export interface Light {
	glyph: string;
	color: ThemeColor;
	/** 0..1 along the green ramp: a running light steps through it; a fresh `done` light settles from 1 to 0. */
	ramp: number;
}

/**
 * The one owner of a state's light. Every surface (footer, tool, agent and work rows, phase line, page badges) takes
 * its glyph and colour from here. A running light's colour steps up a green ramp, one step per `MOTION.spinnerMs`, then
 * starts over (reduced motion: solid `success`); a `done` light settles once over `MOTION.flashMs`. No light changes
 * brightness up and down.
 */
export function lightOf(state: UiState, options: LightOptions = {}): Light {
	const base = { glyph: LIGHT_GLYPH[state], color: LIGHT_COLOR[state] };
	if (animationClock.isReducedMotion()) return { ...base, ramp: 0 };
	if (state === "running") {
		const step = Math.floor((options.now ?? animationClock.frameTime()) / MOTION.spinnerMs) % RAMP_STEPS;
		return { ...base, ramp: step / (RAMP_STEPS - 1) };
	}
	if (state === "done" && options.since !== undefined) {
		const now = options.now ?? animationClock.decorationTime();
		return { ...base, ramp: settle(now, options.since) };
	}
	return { ...base, ramp: 0 };
}

/** The bright end of the green ramp, the theme's `success` mixed toward it: lighter on a dark theme, deeper on a light one. */
function brightGreen(theme: MarkTheme): Color {
	return theme.appearance === "light" ? rgbColor(0, 150, 60) : rgbColor(150, 255, 170);
}

/** A state's light painted (`lightOf`) in `theme`; a theme without concrete colours draws the role colour. */
export function stateLight(theme: MarkTheme, state: UiState, options: LightOptions = {}): string {
	const { glyph, color, ramp } = lightOf(state, options);
	return glow(theme, color, brightGreen(theme), ramp * RAMP_REACH, glyph);
}

/** Whether a light still moves: a running one on the clock, a fresh done one until it has settled. */
export function lightMoves(state: UiState, options: LightOptions = {}): boolean {
	if (animationClock.isReducedMotion()) return false;
	if (state === "running") return true;
	if (state !== "done" || options.since === undefined) return false;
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
	const light = stateLight(theme, shown.state);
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
	/** When the state was entered: a `done` mark glows briefly after it. */
	since?: number;
	/** Draw the state light (`stateLight`) instead of the state's outcome glyph. */
	light?: boolean;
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
 * colour; a fresh `done` glows and settles once, every other state is still. In reduced motion every mark is its static
 * glyph in its colour.
 */
export function stateMark(theme: MarkTheme, state: UiState, options: MarkOptions = {}): string {
	if (options.light) return stateLight(theme, state, options);
	const color = STATE_COLOR[state];
	if (state !== "done" || animationClock.isReducedMotion()) return theme.fg(color, GLYPH[state]);
	const now = options.now ?? animationClock.decorationTime();
	const left = options.since === undefined ? 0 : settle(now, options.since);
	return glow(theme, color, brightGreen(theme), RAMP_REACH * left, GLYPH.done);
}

/** Whether an outcome mark in `state` still moves at `now` (a done flash): its owner subscribes to the clock only while it does. */
export function markMoves(state: UiState, options: MarkOptions = {}): boolean {
	return !options.light && lightMoves(state, options) && state === "done";
}

/** The frame interval of a moving outcome mark (the flash). */
export const MARK_FRAME_MS: number = MOTION.glowFrameMs;

/** What `liveShimmer` needs from a theme: concrete colours and their colour mode. */
export interface ShimmerTheme {
	fg(color: ThemeColor, text: string): string;
	readonly colors: Readonly<Partial<Record<string, Color>>>;
	/** The terminal's default colors: the shimmer runs between them. */
	readonly terminalDefaults?: { readonly foreground: Color; readonly background: Color };
	readonly appearance?: "dark" | "light";
	getColorMode(): Parameters<typeof shimmerText>[1]["mode"];
}

/** How far the resting colour of a shimmer sits from the terminal's foreground toward its background. */
const SHIMMER_REST = 0.45;

/**
 * `text` with the light band every live label shares: the terminal's foreground, dimmed toward its background at rest
 * and full at the band's centre (a theme without the terminal's colours uses its `text` peaking toward the accent;
 * 16 colors use dim and bold). It is plain `text` colour in reduced motion and in a theme without concrete colours.
 */
export function liveShimmer(theme: ShimmerTheme, text: string, now?: number): string {
	try {
		const { text: base, accent } = theme.colors;
		const defaults = theme.terminalDefaults;
		if (!animationClock.isReducedMotion() && defaults) {
			const { foreground, background } = defaults;
			const rest = mixColors(foreground, background, SHIMMER_REST);
			return shimmerText(text, {
				base: rest,
				peak: foreground,
				mode: theme.getColorMode(),
				...(now === undefined ? {} : { now }),
			});
		}
		if (!animationClock.isReducedMotion() && base && accent) {
			const peak = mixColors(base, accent, theme.appearance === "light" ? 0.7 : 0.55);
			return shimmerText(text, { base, peak, mode: theme.getColorMode(), ...(now === undefined ? {} : { now }) });
		}
	} catch {
		// A theme without concrete colours draws the text plain.
	}
	return theme.fg("text", text);
}
