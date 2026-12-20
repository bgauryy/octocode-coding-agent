/** Gradients, the glyph charset and the design tokens built on the color model. */

import { backgroundAnsi, foregroundAnsi, mixColors, type Color } from "./terminal-color-model.ts";
import type { TerminalColorMode } from "./terminal-types.ts";
import { graphemeSegments, graphemeWidth, visibleWidth } from "./terminal-width.ts";

export interface GradientOptions {
	/** Color at the start (`linear`) or at both ends (`center`). */
	from: Color;
	/** Color at the end (`linear`) or in the middle (`center`). */
	to: Color;
	mode: TerminalColorMode;
	/** Paint the text (default) or the cells behind it. */
	layer?: "foreground" | "background";
	/** `linear` (default): `from` to `to` left to right. `center`: `from` at both ends, `to` in the middle. */
	shape?: "linear" | "center";
}

/** Color steps a gradient is quantized to: neighbouring cells of one step share one escape sequence. */
export const STEPS = 8;

/**
 * Whether two colors can blend in `mode`: truecolor or 256 colors, and neither a palette index. A palette color
 * follows the terminal's own palette, which a fixed mix would override, and 16 colors cannot show a blend at all.
 */
export function canBlendColors(from: Color, to: Color, mode: TerminalColorMode): boolean {
	return (mode === "truecolor" || mode === "256color") && from.kind !== "indexed" && to.kind !== "indexed";
}

/**
 * A painter for a static gradient across a run of plain text, or undefined when the colors cannot blend in `mode`
 * (see `canBlendColors`), so the caller keeps its flat style. The color steps are computed once here; painting is
 * one table lookup per cell. Text that already carries escape sequences gets the `from` color flat, since its own
 * codes would cut the ramp.
 */
export function createGradient(options: GradientOptions): ((text: string) => string) | undefined {
	const { from, to, mode } = options;
	if (!canBlendColors(from, to, mode)) return undefined;
	const paint = options.layer === "background" ? backgroundAnsi : foregroundAnsi;
	const close = options.layer === "background" ? "\x1b[49m" : "\x1b[39m";
	const codes = Array.from({ length: STEPS + 1 }, (_, step) =>
		paint(step === 0 ? from : step === STEPS ? to : mixColors(from, to, step / STEPS), mode),
	);
	const center = options.shape === "center";
	return (text) => {
		if (text.length === 0) return text;
		if (text.includes("\x1b")) return `${codes[0]}${text}${close}`;
		const last = Math.max(1, visibleWidth(text) - 1);
		let out = "";
		let current: string | undefined;
		let cell = 0;
		for (const char of graphemeSegments(text)) {
			const x = Math.min(1, cell / last);
			const code = codes[Math.round((center ? 1 - Math.abs(2 * x - 1) : x) * STEPS)];
			if (code !== current) {
				out += code;
				current = code;
			}
			out += char;
			cell += graphemeWidth(char);
		}
		return `${out}${close}`;
	};
}
/**
 * Whether the terminal's locale cannot show the design marks. The locale is the first non-empty of LC_ALL, LC_CTYPE
 * and LANG; it is ASCII-only when it names no UTF-8 charset (`C`, `POSIX`, `en_US.ISO-8859-1`). With no locale set the
 * glyphs stay: containers and SSH sessions often set none while their terminal draws UTF-8.
 */
export function isAsciiLocale(env: Readonly<Record<string, string | undefined>>, _platform: string): boolean {
	const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find((value) => value !== undefined && value !== "");
	if (locale === undefined) return false;
	return !/utf-?8/i.test(locale);
}
/**
 * The terminal design language shared by every surface: one mark per state, one spinner, one ellipsis, one set of
 * motion timings. Pure data: colours stay in the host's theme, which maps each state to a colour role.
 */

/** Read once at startup: a locale without UTF-8 gets ASCII stand-ins, one per mark, so every state keeps its own. */
const ascii = isAsciiLocale(process.env, process.platform);

/** The six states a tool, agent, question or run can be in. */
export type UiState = "pending" | "running" | "waiting" | "done" | "failed" | "stopped";

/**
 * Spinner frame sets. One thing on screen spins, the loader (`Loader`, drawn through `spinnerFrame`); every other
 * running mark is the still `GLYPH.running`, never a spinner frame held still.
 */
export const SPINNER = {
	braille: ascii ? ["|", "/", "-", "\\"] : ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	phase: ascii ? ["|", "/", "-", "\\"] : ["◐", "◓", "◑", "◒"],
} as const satisfies Record<string, readonly string[]>;

/**
 * Marks. A state has one outcome glyph (`✓` done, `✗` failed, `⊘` stopped, `◇` waiting, `◐` running, `○` pending)
 * and one state light (`LIGHT_GLYPH`, where settled `done` is `●`); both match `crates/octocode-tui/src/theme/state.rs`.
 * Presence and structure marks never stand for a state.
 */
const UNICODE_GLYPH = {
	pending: "○",
	running: "◐",
	waiting: "◇",
	done: "✓",
	failed: "✗",
	stopped: "⊘",
	/** Presence: a live session or connected server, never a state. */
	live: "●",
	message: "✉",
	warning: "▲",
	/** The empty or switched-off mark of a page badge (`∅ off`); never a state light. */
	none: "∅",
	turn: "✻",
	collapsed: "▸",
	expanded: "▾",
	cursor: "›",
	gutter: "⎿",
	reason: "↳",
	/** Leads a line of notes under a card: what the system adds about an action. Not a fold marker. */
	note: "▸",
	/** From one value to another (`A → B`), a state change or a question's answer. */
	arrow: "→",
	userBar: "▎",
	branch: "⎇",
	search: "⌕",
	rule: "─",
	bullet: "•",
	range: "–",
	up: "↑",
	down: "↓",
	gaugeFill: "▰",
	gaugeTrack: "▱",
	queued: "◷",
	held: "⏸",
} as const;

const ASCII_GLYPH: Readonly<Record<keyof typeof UNICODE_GLYPH, string>> = {
	pending: "o",
	running: "*",
	waiting: "?",
	done: "+",
	failed: "x",
	stopped: "#",
	live: "@",
	message: "=",
	warning: "!",
	none: "-",
	turn: "~",
	collapsed: ">",
	expanded: "v",
	cursor: ">",
	gutter: "|",
	reason: "L",
	note: ">",
	arrow: "->",
	userBar: "|",
	branch: "@",
	search: "?",
	rule: "-",
	bullet: "*",
	range: "-",
	up: "^",
	down: "v",
	gaugeFill: "#",
	gaugeTrack: "-",
	queued: "~",
	held: "=",
};

export const GLYPH: Readonly<Record<keyof typeof UNICODE_GLYPH, string>> = ascii ? ASCII_GLYPH : UNICODE_GLYPH;

/**
 * The state light: the one-cell mark in front of a tool, agent or work row and in the footer (`○ ◐ ◇ ● ✗ ⊘` in
 * Unicode, `o * ? + x #` in ASCII), 1:1 with `crates/octocode-tui/src/theme/state.rs`. A running light steps
 * `SPINNER.phase` when motion is active and holds `◐` in reduced motion.
 */
const UNICODE_LIGHT = {
	pending: "○",
	running: "◐",
	waiting: "◇",
	done: "●",
	failed: "✗",
	stopped: "⊘",
} as const satisfies Readonly<Record<UiState, string>>;

const ASCII_LIGHT: Readonly<Record<UiState, string>> = {
	pending: "o",
	running: "*",
	waiting: "?",
	done: "+",
	failed: "x",
	stopped: "#",
};

export const LIGHT_GLYPH: Readonly<Record<UiState, string>> = ascii ? ASCII_LIGHT : UNICODE_LIGHT;

/** Glyph marks: one cell wide in common terminals, none shared with a `GLYPH` mark; the theme colours them. */
const TONE_GLYPH: Readonly<Record<"calm" | "caution" | "problem", string>> = ascii
	? { calm: "~", caution: "^", problem: "!" }
	: { calm: "≋", caution: "∴", problem: "◆" };
/** Sea emoji: the opt-in branding for the same three tones. */
const TONE_EMOJI = { calm: "🐚", caution: "🦀", problem: "🦈" } as const;
/** The mark of the main session in a terminal title, and the non-emoji subagent mark. */
const TITLE_GLYPH = ascii ? "*" : "◈";
const SUBAGENT_GLYPH = ascii ? "&" : "◈";
const TITLE_EMOJI = "🦑";
const SUBAGENT_EMOJI = "🐙";

let emojiMarks = false;

/** Whether tone marks and the terminal title use emoji (width varies by terminal) instead of glyphs. Off by default. */
export function setEmojiMarks(enabled: boolean): void {
	emojiMarks = enabled;
}

/** True when `emojiMarks` is enabled and the locale supports UTF-8. */
export function isEmojiMarksEnabled(): boolean {
	return emojiMarks && !ascii;
}

/** The main session's mark in a terminal title: a glyph, or the squid emoji when emoji marks are on. */
export function titleMark(): string {
	return isEmojiMarksEnabled() ? TITLE_EMOJI : TITLE_GLYPH;
}

/** Entity mark for a main or subagent label: emoji when `emojiMarks` is enabled on UTF-8, else a width-safe glyph. */
export function entityMark(kind: "main" | "subagent"): string {
	if (isEmojiMarksEnabled()) return kind === "main" ? TITLE_EMOJI : SUBAGENT_EMOJI;
	return kind === "main" ? TITLE_GLYPH : SUBAGENT_GLYPH;
}

/**
 * Marks for the tone of a notice, shown beside its state glyph and never instead of it: `calm` good news or a plain
 * note, `caution` a warning or trade-off, `problem` an error or risk. Read at use, so `setEmojiMarks` reaches them.
 */
export const TONE = {
	get calm(): string {
		return isEmojiMarksEnabled() ? TONE_EMOJI.calm : TONE_GLYPH.calm;
	},
	get caution(): string {
		return isEmojiMarksEnabled() ? TONE_EMOJI.caution : TONE_GLYPH.caution;
	},
	get problem(): string {
		return isEmojiMarksEnabled() ? TONE_EMOJI.problem : TONE_GLYPH.problem;
	},
};

/** The one ellipsis, and the one separator between items on a line. */
export const ELLIPSIS = ascii ? "..." : "…";
export const SEPARATOR = ascii ? " | " : " · ";

/** Motion timings, in milliseconds. */
export const MOTION = {
	/** Shared motion step (`crates/octocode-tui/src/theme/glyphs.rs` `MOTION_STEP = 120ms`). */
	spinnerMs: 120,
	/** How long a foreground spinner stays hidden after it starts: work that ends sooner never flashes one. */
	spinnerDelayMs: 200,
	/** A light band crossing a live label (thinking, the working verb); every band shares one epoch, so labels sweep in step. */
	shimmerPeriodMs: 2_000,
	/** How long a just-finished mark glows before it settles. */
	flashMs: 450,
	/** Frame interval of the done flash: smooth enough, on the spinner's beat so the two share wakeups. */
	glowFrameMs: 200,
	/** Step of decoration while the terminal is unfocused: it keeps moving, slowly, so a background session still looks alive. */
	unfocusedDecorMs: 500,
	/** A color moving from one state to the next (the editor border's tone): short enough not to delay the state it shows. */
	fadeMs: 240,
	/** Frame interval of a fade: six steps across `fadeMs`, a one-off cost per state change. */
	fadeFrameMs: 40,
	/** Frame interval of the one-time banner reveal: smooth enough for a wipe, a quarter of a 60 Hz redraw budget. */
	bannerFrameMs: 64,
	/** Longest the banner reveal may run. */
	bannerRevealMs: 600,
	/** Elapsed-time counters. */
	tickMs: 1_000,
} as const;

/** 1 at `since`, easing to 0 after `durationMs` (ease-out): how much a just-finished mark still glows. */
export function settle(now: number, since: number, durationMs: number = MOTION.flashMs): number {
	const t = Math.min(1, Math.max(0, (now - since) / durationMs));
	return (1 - t) * (1 - t);
}
