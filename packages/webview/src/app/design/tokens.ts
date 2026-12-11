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

export type PaletteName = "dark" | "light";

export interface ThemeToken {
	name: string;
	group: TokenGroup;
	usage: string;
	/** A palette colour name, a literal `#rrggbb`, or empty for the terminal's default text colour. */
	dark: string;
	light: string;
}

const PALETTES: Record<PaletteName, Record<string, string>> = {
	dark: {
		purple: "#C084FC",
		purpleDeep: "#A78BFA",
		teal: "#5EEAD4",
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
};

/** The page background each palette is drawn on, and the default text colour. */
export const SURFACE: Record<PaletteName, { background: string; text: string }> = {
	dark: { background: "#0D1117", text: "#E6EDF3" },
	light: { background: "#FFFFFF", text: "#24292F" },
};

/** Resolves a colour reference of `palette` to a hex value (the palette's text colour when empty). */
export function resolveColor(reference: string, palette: PaletteName): string {
	if (reference === "") return SURFACE[palette].text;
	return reference.startsWith("#") ? reference : (PALETTES[palette][reference] ?? SURFACE[palette].text);
}

// [name, group, dark, light, usage]; a single colour reference applies to both palettes.
type Row = readonly [string, TokenGroup, string, string, string];

const ROWS: readonly Row[] = [
	["accent", "core", "purple", "purple", "Primary accent (logo, selected items, cursor)"],
	["success", "core", "green", "green", "Success states"],
	["error", "core", "red", "red", "Error states"],
	["warning", "core", "gold", "gold", "Warning states"],
	["muted", "core", "muted", "muted", "Secondary text"],
	["dim", "core", "dim", "dim", "Very dimmed text"],
	["text", "core", "", "", "Default text colour"],
	["border", "border", "line", "line", "Normal borders"],
	["borderAccent", "border", "purpleDeep", "purpleDeep", "Highlighted borders"],
	["borderMuted", "border", "lineSoft", "lineSoft", "Subtle borders"],
	["scrollbarTrack", "scrollbar", "muted", "muted", "Scrollbar track (falls back to muted)"],
	["scrollbarThumb", "scrollbar", "", "", "Scrollbar thumb (falls back to text)"],
	["userMessageText", "message", "", "", "User message text"],
	["customMessageText", "message", "ink", "ink", "Custom message text"],
	["customMessageLabel", "message", "purple", "purple", "Custom message type label"],
	["toolTitle", "tool", "purple", "purple", "Tool box title"],
	["toolOutput", "tool", "ink", "ink", "Tool box output text"],
	["toolReason", "tool", "teal", "teal", "Line saying why a tool was called"],
	["mdHeading", "markdown", "purpleDeep", "purpleDeep", "Markdown headings"],
	["mdLink", "markdown", "lav", "lav", "Markdown link text"],
	["mdLinkUrl", "markdown", "dim", "dim", "Markdown link URL"],
	["mdCode", "markdown", "cyan", "cyan", "Markdown inline code"],
	["mdCodeBlockBorder", "markdown", "faint", "faint", "Markdown code block fences"],
	["mdQuote", "markdown", "muted", "muted", "Markdown blockquote text"],
	["mdQuoteBorder", "markdown", "faint", "faint", "Markdown blockquote border"],
	["mdHr", "markdown", "faint", "faint", "Markdown horizontal rule"],
	["mdListBullet", "markdown", "purple", "purple", "Markdown list bullets"],
	["toolDiffAdded", "diff", "green", "green", "Added diff lines"],
	["toolDiffRemoved", "diff", "red", "red", "Removed diff lines"],
	["toolDiffContext", "diff", "dim", "dim", "Context diff lines"],
	["syntaxComment", "syntax", "dim", "dim", "Comments"],
	["syntaxKeyword", "syntax", "coral", "coral", "Keywords"],
	["syntaxFunction", "syntax", "lav", "lav", "Function names"],
	["syntaxVariable", "syntax", "ink", "ink", "Variable names"],
	["syntaxString", "syntax", "green", "green", "String literals"],
	["syntaxNumber", "syntax", "gold", "gold", "Number literals"],
	["syntaxType", "syntax", "cyan", "cyan", "Type names"],
	["syntaxOperator", "syntax", "teal", "teal", "Operators"],
	["syntaxPunctuation", "syntax", "muted", "muted", "Punctuation"],
	["thinkingOff", "thinking", "faint", "faint", "Thinking level: off"],
	["thinkingMinimal", "thinking", "muted", "muted", "Thinking level: minimal"],
	["thinkingLow", "thinking", "cyan", "cyan", "Thinking level: low"],
	["thinkingMedium", "thinking", "lav", "lav", "Thinking level: medium"],
	["thinkingHigh", "thinking", "purpleDeep", "purpleDeep", "Thinking level: high"],
	["thinkingXhigh", "thinking", "purple", "purple", "Thinking level: xhigh"],
	["thinkingMax", "thinking", "#E879F9", "#A21CAF", "Thinking level: max"],
	["thinkingText", "thinking", "muted", "muted", "Thinking block text"],
	["bashMode", "mode", "dim", "dim", "Editor border in bash mode"],
	["brandStart", "core", "#8B5CF6", "#5B21B6", "Brand gradient start"],
	["brandMid", "core", "#A855F7", "#6D28D9", "Brand gradient middle"],
	["brandEnd", "core", "#D8B4FE", "#8B5CF6", "Brand gradient end"],
	["brandGlow", "core", "#FAF5FF", "#A78BFA", "Brand shimmer glow"],
	["selectedBg", "background", "#2C2838", "#F0EAFB", "Selected item background"],
	["searchMatchBg", "background", "#4A3A12", "#FEF08A", "Transcript search match background"],
	["searchMatchText", "core", "ink", "ink", "Transcript search match foreground"],
	["userMessageBg", "background", "#161B22", "#EFF3F6", "User message background"],
	["customMessageBg", "background", "#1A1426", "#F3E8FF", "Custom message background"],
];

export const THEME_TOKENS: readonly ThemeToken[] = ROWS.map(([name, group, dark, light, usage]) => ({
	name,
	group,
	dark,
	light,
	usage,
}));

export function tokenColor(name: string, palette: PaletteName): string {
	const token = THEME_TOKENS.find((candidate) => candidate.name === name);
	return resolveColor(token ? token[palette] : "", palette);
}
