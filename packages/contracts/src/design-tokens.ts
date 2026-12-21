/**
 * Canonical semantic UI state tokens and theme palettes shared across TUI and Webview.
 *
 * Pure serializable TypeScript with zero host, DOM, Node, or DB imports.
 */

export const SEMANTIC_UI_STATES = ["pending", "running", "done", "stopped", "failed", "not-run"] as const;
export type SemanticUiState = (typeof SEMANTIC_UI_STATES)[number];

export type SemanticStateTone = "neutral" | "accent" | "success" | "muted" | "danger" | "warning";

export interface SemanticStateToken {
	readonly state: SemanticUiState;
	/** Unicode glyph rendered on UTF-8 terminals and Web surfaces. */
	readonly glyph: string;
	/** 7-bit ASCII fallback glyph for non-UTF-8 locales. */
	readonly asciiGlyph: string;
	/** Human-readable label for status text and accessible names. */
	readonly label: string;
	/** Canonical CSS class slug (`status-*`). */
	readonly className: `status-${SemanticUiState}`;
	/** Semantic colour role matching the theme token palette. */
	readonly tone: SemanticStateTone;
	/** CSS custom property carrying the state's foreground colour. */
	readonly cssVar: `--state-${SemanticUiState}`;
}

/** One canonical visual grammar for pending, running, done, stopped, failed, and not-run states. */
export const SEMANTIC_STATE_TOKENS: Readonly<Record<SemanticUiState, SemanticStateToken>> = {
	pending: {
		state: "pending",
		glyph: "○",
		asciiGlyph: "o",
		label: "Pending",
		className: "status-pending",
		tone: "neutral",
		cssVar: "--state-pending",
	},
	running: {
		state: "running",
		glyph: "◐",
		asciiGlyph: "*",
		label: "Running",
		className: "status-running",
		tone: "accent",
		cssVar: "--state-running",
	},
	done: {
		state: "done",
		glyph: "✓",
		asciiGlyph: "+",
		label: "Done",
		className: "status-done",
		tone: "success",
		cssVar: "--state-done",
	},
	stopped: {
		state: "stopped",
		glyph: "■",
		asciiGlyph: "x",
		label: "Stopped",
		className: "status-stopped",
		tone: "muted",
		cssVar: "--state-stopped",
	},
	failed: {
		state: "failed",
		glyph: "✗",
		asciiGlyph: "!",
		label: "Failed",
		className: "status-failed",
		tone: "danger",
		cssVar: "--state-failed",
	},
	"not-run": {
		state: "not-run",
		glyph: "◌",
		asciiGlyph: ".",
		label: "Not run",
		className: "status-not-run",
		tone: "warning",
		cssVar: "--state-not-run",
	},
};

const STATE_ALIASES: Readonly<Record<string, SemanticUiState>> = {
	pending: "pending",
	queued: "pending",
	backlog: "pending",
	todo: "pending",
	running: "running",
	ongoing: "running",
	active: "running",
	working: "running",
	"in-progress": "running",
	done: "done",
	completed: "done",
	complete: "done",
	ok: "done",
	passed: "done",
	success: "done",
	stopped: "stopped",
	aborted: "stopped",
	halted: "stopped",
	interrupted: "stopped",
	failed: "failed",
	error: "failed",
	errored: "failed",
	"not-run": "not-run",
	skipped: "not-run",
	cancelled: "not-run",
	canceled: "not-run",
};

/** Normalize any raw status string (e.g. `"not run"`, `"completed"`, `"aborted"`) to a canonical semantic UI state. */
export function normalizeSemanticUiState(raw: string): SemanticUiState {
	const slug = raw
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, "-");
	return STATE_ALIASES[slug] ?? "pending";
}

/** Resolve the canonical design token for a semantic UI state or raw status string. */
export function semanticStateToken(status: string): SemanticStateToken {
	return SEMANTIC_STATE_TOKENS[normalizeSemanticUiState(status)];
}

export type ThemeCssVar =
	| "--bg"
	| "--surface"
	| "--surface-2"
	| "--surface-3"
	| "--border"
	| "--border-soft"
	| "--text"
	| "--text-2"
	| "--text-3"
	| "--accent"
	| "--accent-strong"
	| "--accent-soft"
	| "--accent-line"
	| "--on-accent"
	| "--brand-start"
	| "--brand-mid"
	| "--brand-end"
	| "--brand-glow"
	| "--success"
	| "--danger"
	| "--warning"
	| "--tool"
	| "--agent"
	| "--teal"
	| "--coral"
	| "--lav"
	| "--shadow-sm"
	| "--shadow-md"
	| "--shadow-lg"
	| "--scrim";

export interface ThemeTokenPalette {
	readonly colorScheme: "light" | "dark";
	readonly vars: Readonly<Record<ThemeCssVar, string>>;
}

export const LIGHT_THEME_TOKENS: ThemeTokenPalette = {
	colorScheme: "light",
	vars: {
		"--bg": "#f6f8fa",
		"--surface": "#ffffff",
		"--surface-2": "#f6f8fa",
		"--surface-3": "#eaeef2",
		"--border": "#d0d7de",
		"--border-soft": "#eaeef2",
		"--text": "#24292f",
		"--text-2": "#4b5563",
		"--text-3": "#5b6472",
		"--accent": "#6d28d9",
		"--accent-strong": "#5b21b6",
		"--accent-soft": "#f3e8ff",
		"--accent-line": "#ddd6fe",
		"--on-accent": "#ffffff",
		"--brand-start": "#5b21b6",
		"--brand-mid": "#6d28d9",
		"--brand-end": "#8b5cf6",
		"--brand-glow": "#a78bfa",
		"--success": "#166534",
		"--danger": "#b91c1c",
		"--warning": "#855c00",
		"--tool": "#0369a1",
		"--agent": "#6d28d9",
		"--teal": "#0d9488",
		"--coral": "#c2410c",
		"--lav": "#4f46e5",
		"--shadow-sm": "0 1px 2px rgb(31 35 40 / .06)",
		"--shadow-md": "0 4px 12px rgb(31 35 40 / .08)",
		"--shadow-lg": "0 24px 64px rgb(31 35 40 / .22)",
		"--scrim": "rgb(13 17 23 / .35)",
	},
};

export const DARK_THEME_TOKENS: ThemeTokenPalette = {
	colorScheme: "dark",
	vars: {
		"--bg": "#0d1117",
		"--surface": "#161b22",
		"--surface-2": "#1c2128",
		"--surface-3": "#21262d",
		"--border": "#30363d",
		"--border-soft": "#21262d",
		"--text": "#e6edf3",
		"--text-2": "#a7b0bc",
		"--text-3": "#8b949e",
		"--accent": "#c084fc",
		"--accent-strong": "#a78bfa",
		"--accent-soft": "#1a1426",
		"--accent-line": "#3b2a5c",
		"--on-accent": "#0d1117",
		"--brand-start": "#8b5cf6",
		"--brand-mid": "#b264fa",
		"--brand-end": "#dfb8ff",
		"--brand-glow": "#faf5ff",
		"--success": "#56d364",
		"--danger": "#ff6b6b",
		"--warning": "#f2c14e",
		"--tool": "#7dd3fc",
		"--agent": "#c084fc",
		"--teal": "#5eead4",
		"--coral": "#ff8a65",
		"--lav": "#a5b4fc",
		"--shadow-sm": "0 1px 2px rgb(0 0 0 / .3)",
		"--shadow-md": "0 4px 12px rgb(0 0 0 / .35)",
		"--shadow-lg": "0 24px 64px rgb(0 0 0 / .6)",
		"--scrim": "rgb(0 0 0 / .55)",
	},
};

/** Render a theme token palette as CSS custom property declarations for `:root`. */
export function formatThemeTokensCss(palette: ThemeTokenPalette): string {
	const declarations = Object.entries(palette.vars)
		.map(([name, value]) => `\t${name}: ${value};`)
		.join("\n");
	return `\n\tcolor-scheme: ${palette.colorScheme};\n${declarations}\n`;
}
