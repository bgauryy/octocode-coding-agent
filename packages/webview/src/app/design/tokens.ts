export type TokenGroup =
	| "core"
	| "border"
	| "scrollbar"
	| "message"
	| "tool"
	| "markdown"
	| "diff"
	| "syntax"
	| "thinking"
	| "mode"
	| "background";

export const TOKEN_GROUPS: readonly TokenGroup[] = [
	"core",
	"border",
	"scrollbar",
	"message",
	"tool",
	"markdown",
	"diff",
	"syntax",
	"thinking",
	"mode",
	"background",
];

export type PaletteName = "dark" | "light" | "colorblind" | "colorblind-light";

export const PALETTE_NAMES: readonly PaletteName[] = ["dark", "light", "colorblind", "colorblind-light"];

export interface ThemeToken {
	name: string;
	group: TokenGroup;
	usage: string;
	/** A palette colour name, a literal `#rrggbb`, or empty for the terminal's default colour. */
	dark: string;
	light: string;
	colorblind: string;
	"colorblind-light": string;
}

const PALETTES: Record<PaletteName, Record<string, string>> = {
	dark: {
		purple: "#C084FC",
		purpleDeep: "#A78BFA",
		teal: "#5EEAD4",
		tealDeep: "#2DD4BF",
		gold: "#F2C14E",
		coral: "#FF8A65",
		green: "#56D364",
		red: "#FF6B6B",
		lav: "#A5B4FC",
		cyan: "#7DD3FC",
		ink: "#E6EDF3",
		muted: "#A7B0BC",
		dim: "#8B949E",
		faint: "#6E7681",
		line: "#8B949E",
		lineSoft: "#6E7681",
	},
	light: {
		purple: "#6D28D9",
		purpleDeep: "#5B21B6",
		teal: "#09776D",
		tealDeep: "#0F766E",
		gold: "#855C00",
		coral: "#BE3F0B",
		green: "#166534",
		red: "#B91C1C",
		lav: "#4F46E5",
		cyan: "#0369A1",
		ink: "#24292F",
		muted: "#4B5563",
		dim: "#5B6472",
		faint: "#6E7781",
		line: "#5F6B78",
		lineSoft: "#7D8794",
	},
	colorblind: {
		purple: "#CC79A7",
		purpleDeep: "#D79BBD",
		teal: "#56B4E9",
		tealDeep: "#56B4E9",
		gold: "#F0E442",
		coral: "#FF9F40",
		green: "#56B4E9",
		red: "#FF8A3D",
		lav: "#9DC8F2",
		cyan: "#8FD3F4",
		ink: "#E6EDF3",
		muted: "#A7B0BC",
		dim: "#8B949E",
		faint: "#6E7681",
		line: "#8B949E",
		lineSoft: "#6E7681",
	},
	"colorblind-light": {
		purple: "#A02C74",
		purpleDeep: "#8E2466",
		teal: "#006C8F",
		tealDeep: "#006C8F",
		gold: "#7A5F00",
		coral: "#BE3F0B",
		green: "#00669E",
		red: "#B34700",
		lav: "#2E4FA8",
		cyan: "#00668F",
		ink: "#24292F",
		muted: "#4B5563",
		dim: "#5B6472",
		faint: "#6E7781",
		line: "#5F6B78",
		lineSoft: "#7D8794",
	},
};

/** The page background each palette is drawn on, and the default text colour. */
export const SURFACE: Record<PaletteName, { background: string; text: string }> = {
	dark: { background: "#0D1117", text: "#E6EDF3" },
	light: { background: "#FFFFFF", text: "#24292F" },
	colorblind: { background: "#0D1117", text: "#E6EDF3" },
	"colorblind-light": { background: "#FFFFFF", text: "#24292F" },
};

/** Resolves a colour reference of `palette` to a hex value (the palette's surface colour when empty). */
export function resolveColor(reference: string, palette: PaletteName, slot: "fg" | "bg" = "fg"): string {
	if (reference === "") return slot === "bg" ? SURFACE[palette].background : SURFACE[palette].text;
	return reference.startsWith("#") ? reference : (PALETTES[palette][reference] ?? SURFACE[palette].text);
}

/** WCAG 2.1 relative contrast ratio between two `#RRGGBB` hex colors. */
export function contrastRatio(a: string, b: string): number {
	const lum = (hex: string) => {
		const ch = [1, 3, 5].map((idx) => {
			const v = Number.parseInt(hex.slice(idx, idx + 2), 16) / 255;
			return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
	};
	const [l1, l2] = [lum(a), lum(b)];
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

type Row = readonly [string, TokenGroup, string, string, string, string, string];

const ROWS: readonly Row[] = [
	["accent", "core", "purple", "purple", "purple", "purple", "Primary accent (logo, selected items, cursor)"],
	["success", "core", "green", "green", "green", "green", "Success states & settled Done marks"],
	["error", "core", "red", "red", "red", "red", "Error states & failure flares"],
	["warning", "core", "gold", "gold", "gold", "gold", "Attention, waiting & open-item warnings"],
	["running", "core", "cyan", "#075FA8", "purple", "purple", "Work in progress: running lights & spinners"],
	["muted", "core", "muted", "muted", "muted", "muted", "Secondary text, working detail, stopped marks"],
	["dim", "core", "dim", "dim", "dim", "dim", "Subtle hints, elapsed clocks, hashes"],
	["text", "core", "", "", "", "", "Default foreground text"],
	["brandStart", "core", "#8B5CF6", "#5B21B6", "#B0568A", "#7A1F58", "Brand ramp start (banner)"],
	["brandMid", "core", "#B264FA", "#6D28D9", "#CC79A7", "#A02C74", "Brand ramp midpoint"],
	["brandEnd", "core", "#DFB8FF", "#8B5CF6", "#E3A9C8", "#C0548F", "Brand ramp end"],
	["brandGlow", "core", "#FAF5FF", "#A78BFA", "#F5DCEA", "#D98AB5", "Brand shimmer"],
	["searchMatchText", "core", "ink", "ink", "ink", "ink", "Transcript search match foreground"],
	["border", "border", "line", "line", "line", "line", "Normal borders & centered rule gradients"],
	[
		"borderAccent",
		"border",
		"purpleDeep",
		"purpleDeep",
		"purpleDeep",
		"purpleDeep",
		"Focused overlay & active borders",
	],
	["borderMuted", "border", "lineSoft", "lineSoft", "lineSoft", "lineSoft", "Subtle dividers & inactive chrome"],
	["scrollbarTrack", "scrollbar", "faint", "lineSoft", "faint", "lineSoft", "Scrollbar track"],
	["scrollbarThumb", "scrollbar", "muted", "muted", "muted", "muted", "Scrollbar thumb"],
	["userMessageText", "message", "", "", "", "", "User message body text"],
	["customMessageText", "message", "ink", "", "ink", "", "Custom / notice card text"],
	["customMessageLabel", "message", "purple", "purple", "purple", "purple", "Custom message type label"],
	["toolTitle", "tool", "", "", "", "", "Tool card title"],
	["toolOutput", "tool", "ink", "ink", "ink", "ink", "Tool output body"],
	["toolReason", "tool", "dim", "dim", "dim", "dim", "Tool call reason (↳ why)"],
	["mdHeading", "markdown", "purpleDeep", "purpleDeep", "purpleDeep", "purpleDeep", "Markdown headings"],
	["mdLink", "markdown", "lav", "lav", "lav", "lav", "Markdown link text"],
	["mdLinkUrl", "markdown", "dim", "dim", "dim", "dim", "Markdown link URL"],
	["mdCode", "markdown", "cyan", "cyan", "cyan", "cyan", "Markdown inline code"],
	["mdCodeBlock", "markdown", "", "", "", "", "Markdown code block default text"],
	["mdCodeBlockBorder", "markdown", "faint", "faint", "faint", "faint", "Markdown code block fences"],
	["mdQuote", "markdown", "muted", "muted", "muted", "muted", "Markdown blockquote text"],
	["mdQuoteBorder", "markdown", "faint", "faint", "faint", "faint", "Markdown blockquote border"],
	["mdHr", "markdown", "faint", "faint", "faint", "faint", "Markdown horizontal rule"],
	["mdListBullet", "markdown", "purple", "purple", "purple", "purple", "Markdown list bullets"],
	["toolDiffAdded", "diff", "green", "green", "green", "green", "Added diff lines (+P)"],
	["toolDiffRemoved", "diff", "red", "red", "red", "red", "Removed diff lines (−M)"],
	["toolDiffContext", "diff", "dim", "dim", "dim", "dim", "Unchanged diff context"],
	["syntaxComment", "syntax", "dim", "dim", "dim", "dim", "Code comments"],
	["syntaxKeyword", "syntax", "coral", "coral", "coral", "coral", "Language keywords"],
	["syntaxFunction", "syntax", "lav", "lav", "lav", "lav", "Function & method names"],
	["syntaxVariable", "syntax", "ink", "", "ink", "", "Identifiers & variables"],
	["syntaxString", "syntax", "green", "green", "green", "green", "String literals"],
	["syntaxNumber", "syntax", "gold", "gold", "gold", "gold", "Numeric literals"],
	["syntaxType", "syntax", "cyan", "cyan", "cyan", "cyan", "Types & interfaces"],
	["syntaxOperator", "syntax", "teal", "teal", "teal", "teal", "Operators"],
	["syntaxPunctuation", "syntax", "muted", "muted", "muted", "muted", "Delimiters & punctuation"],
	["thinkingOff", "thinking", "faint", "faint", "faint", "faint", "Thinking level: off"],
	["thinkingMinimal", "thinking", "muted", "muted", "muted", "muted", "Thinking level: minimal"],
	["thinkingLow", "thinking", "cyan", "cyan", "cyan", "cyan", "Thinking level: low"],
	["thinkingMedium", "thinking", "lav", "lav", "lav", "lav", "Thinking level: medium"],
	["thinkingHigh", "thinking", "purpleDeep", "purpleDeep", "purpleDeep", "purpleDeep", "Thinking level: high"],
	["thinkingXhigh", "thinking", "purple", "purple", "purple", "purple", "Thinking level: xhigh"],
	["thinkingMax", "thinking", "#E879F9", "#A21CAF", "#F0E442", "#8E2466", "Thinking level: max"],
	["thinkingText", "thinking", "muted", "muted", "muted", "muted", "Thinking header & preview body"],
	["bashMode", "mode", "", "", "", "", "Neutral shell (! bash) editor border: the text ink"],
	["selectedBg", "background", "#241E38", "#EFE9FC", "#1D2633", "#F0EAFB", "Selected row & hover surface"],
	["searchMatchBg", "background", "#46350E", "#FEF08A", "#4D3B14", "#FEF08A", "Transcript search match surface"],
	["userMessageBg", "background", "#141923", "#F1F5F9", "#161B22", "#EFF3F6", "User prompt panel surface"],
	["customMessageBg", "background", "#191326", "#F5EEFF", "#1B2230", "#F3E8FF", "Custom / summary card surface"],
	["toolPendingBg", "background", "", "", "", "", "Optional pending tool band"],
	["toolSuccessBg", "background", "", "", "", "", "Optional completed tool band"],
	["toolErrorBg", "background", "", "", "", "", "Optional failed tool band"],
];

export const THEME_TOKENS: readonly ThemeToken[] = ROWS.map(
	([name, group, dark, light, colorblind, cbLight, usage]) => ({
		name,
		group,
		dark,
		light,
		colorblind,
		"colorblind-light": cbLight,
		usage,
	}),
);

export function tokenColor(name: string, palette: PaletteName): string {
	const token = THEME_TOKENS.find((candidate) => candidate.name === name);
	const slot = token?.group === "background" ? "bg" : "fg";
	return resolveColor(token ? token[palette] : "", palette, slot);
}
