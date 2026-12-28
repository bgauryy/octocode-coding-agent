import type { CSSProperties, ReactNode } from "react";
import type { GallerySize } from "./store.ts";
import { ThemeTokens } from "./ThemeTokens.tsx";
import { type PaletteName, SURFACE, tokenColor } from "./tokens.ts";

interface StoryContext {
	palette: PaletteName;
	variant: string;
	size: GallerySize;
}

export interface Story {
	id: string;
	category: string;
	title: string;
	variants: readonly string[];
	render: (context: StoryContext) => ReactNode;
}

const TONES = ["accent", "success", "warning", "error", "muted"] as const;

function Badge({ tone, palette, label }: { tone: (typeof TONES)[number]; palette: PaletteName; label: string }) {
	const color = tokenColor(tone, palette);
	return (
		<span
			style={{
				color,
				border: `1px solid ${color}`,
				borderRadius: 999,
				padding: "2px 10px",
				fontSize: 12,
				marginRight: 8,
				fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
			}}
		>
			{label}
		</span>
	);
}

function Badges({ palette, variant }: StoryContext) {
	const tones = variant === "default" ? TONES : TONES.filter((tone) => tone === variant);
	return (
		<div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
			{tones.map((tone) => (
				<Badge key={tone} tone={tone} palette={palette} label={tone} />
			))}
		</div>
	);
}

/** Matches `crates/octocode-tui/src/theme/{effects,glyphs}.rs` (`UiState` light + outcome + semantic role). */
const LIGHT_STATES = {
	pending: ["dim", "○", "○", "o", "Queued / idle"],
	running: ["running", "◐", "◐", "*", "Phase loop ◐◓◑◒ (110ms)"],
	waiting: ["warning", "◇", "◇", "?", "Needs user input (still)"],
	done: ["success", "●", "✓", "+", "450ms quadratic settle glow"],
	failed: ["error", "✗", "✗", "x", "450ms OKLCH failure flare"],
	stopped: ["muted", "⊘", "⊘", "#", "User cancelled (still)"],
} as const;

function StateLights({ palette, variant }: StoryContext) {
	const entries = Object.entries(LIGHT_STATES).filter(([state]) => variant === "default" || state === variant);
	const border = tokenColor("borderMuted", palette);
	return (
		<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 10 }}>
			{entries.map(([state, [role, light, outcome, ascii, note]]) => {
				const color = tokenColor(role, palette);
				return (
					<div
						key={state}
						style={{
							padding: "10px 12px",
							borderRadius: 6,
							border: `1px solid ${border}55`,
							fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
							fontSize: 12,
						}}
					>
						<div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
							<span style={{ color, fontSize: 16, fontWeight: 700 }}>{light}</span>
							<span style={{ color, fontSize: 14 }}>{outcome}</span>
							<strong>{state}</strong>
							<span style={{ marginLeft: "auto", color: tokenColor("dim", palette) }}>ASCII {ascii}</span>
						</div>
						<div style={{ color: tokenColor("muted", palette), fontSize: 11 }}>{note}</div>
					</div>
				);
			})}
		</div>
	);
}

const LOADER_FAMILIES = [
	["Pulse", "140 ms", ["·", "∙", "•", "●", "•", "∙"], "Waiting for first token & retry countdown"],
	["Sparkle", "160 ms", ["·", "✦", "✧", "✦"], "Streaming assistant reply in editor border"],
	[
		"Braille",
		"200 ms",
		["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
		"Running tool execution (BrandRamp cosine loop)",
	],
	["Phase", "110 ms", ["◐", "◓", "◑", "◒"], "Active state light on rows & checklists"],
	["Snake", "80 ms", ["⠋", "⠙", "⠚", "⠞", "⠖", "⠦", "⠴", "⠲", "⠳", "⠓"], "Context compaction & background indexing"],
] as const;

function LoadersAndBrand({ palette }: StoryContext) {
	const start = tokenColor("brandStart", palette);
	const mid = tokenColor("brandMid", palette);
	const end = tokenColor("brandEnd", palette);
	const glow = tokenColor("brandGlow", palette);
	const muted = tokenColor("muted", palette);
	const dim = tokenColor("dim", palette);
	return (
		<div style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}>
			<div style={{ marginBottom: 14 }}>
				<div style={{ marginBottom: 6, fontWeight: 600 }}>
					BrandRamp (`brandStart → brandMid → brandEnd → brandGlow`)
				</div>
				<div
					style={{
						height: 18,
						borderRadius: 6,
						background: `linear-gradient(90deg, ${start} 0%, ${mid} 45%, ${end} 82%, ${glow} 100%)`,
					}}
				/>
			</div>
			{LOADER_FAMILIES.map(([name, cadence, frames, usage]) => (
				<div
					key={name}
					style={{
						display: "grid",
						gridTemplateColumns: "84px 64px minmax(150px, auto) 1fr",
						gap: 10,
						alignItems: "center",
						padding: "6px 0",
						borderTop: `1px solid ${tokenColor("borderMuted", palette)}33`,
					}}
				>
					<strong style={{ color: tokenColor("accent", palette) }}>{name}</strong>
					<span style={{ color: dim }}>{cadence}</span>
					<span style={{ letterSpacing: 4, color: mid, fontWeight: 700 }}>{frames.join("")}</span>
					<span style={{ color: muted, fontFamily: "system-ui, sans-serif" }}>{usage}</span>
				</div>
			))}
		</div>
	);
}

function SmartTimeline({ palette, variant }: StoryContext) {
	const c = (name: string) => tokenColor(name, palette);
	const streaming = variant !== "settled";
	return (
		<div
			style={{
				fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
				fontSize: 12.5,
				lineHeight: 1.55,
				display: "flex",
				flexDirection: "column",
				gap: 10,
			}}
		>
			<div style={{ background: c("userMessageBg"), padding: "8px 10px", borderRadius: 4 }}>
				<span style={{ color: c("accent") }}>▎ </span>
				<span>Audit all TUI loaders, theme contrast, and batch collapse flows.</span>
			</div>
			<div>
				{streaming ? (
					<>
						<div>
							<span style={{ color: c("thinkingText") }}>▾ ∴ </span>
							<span style={{ color: c("accent") }}>Thinking…</span>
						</div>
						<div style={{ color: c("dim"), paddingLeft: 16 }}>… 2 earlier rows</div>
						<div style={{ color: c("thinkingText"), fontStyle: "italic", paddingLeft: 16 }}>
							Checking cosine BrandRamp continuity across 10/6/4-frame loader families.
						</div>
						<div style={{ color: c("thinkingText"), fontStyle: "italic", paddingLeft: 16 }}>
							Verifying Read &amp; Search settled outcome mark uses ✓ Done instead of ○ Pending.
						</div>
					</>
				) : (
					<div>
						<span style={{ color: c("thinkingText") }}>▸ ∴ Thought for 4s </span>
						<span style={{ color: c("dim") }}>· ctrl+t expand</span>
					</div>
				)}
			</div>
			<div>
				{streaming ? (
					<>
						<div>
							<span style={{ color: c("accent") }}>◐</span> <span>Read &amp; Search </span>
							<span style={{ color: c("dim") }}>(1/2 calls)…</span>
						</div>
						<div>
							<span style={{ color: c("dim") }}>├─ </span>
							<span style={{ color: c("success") }}>●</span> <span style={{ color: c("toolTitle") }}>Read</span>{" "}
							<span>crates/octocode-tui/src/theme/effects.rs</span> <span style={{ color: c("dim") }}>· 886 lines</span>
						</div>
						<div>
							<span style={{ color: c("dim") }}>└─ </span>
							<span style={{ color: c("accent") }}>◓</span> <span style={{ color: c("toolTitle") }}>Search</span>{" "}
							<span>BrandRamp</span>
						</div>
					</>
				) : (
					<div>
						<span style={{ color: c("success") }}>✓</span> <span>Read &amp; Search </span>
						<span style={{ color: c("dim") }}>(2 calls · 320ms) ▸</span>
					</div>
				)}
			</div>
			{!streaming && (
				<div style={{ color: c("dim") }}>
					<span style={{ color: c("success") }}>●</span> Done 12s · 4 tools · 2 files +1 ~1{" "}
					<span style={{ color: c("toolDiffAdded") }}>(+48</span>{" "}
					<span style={{ color: c("toolDiffRemoved") }}>−9)</span> · cache 94% · /rewind
				</div>
			)}
			<div style={{ color: c("border"), marginTop: 4 }}>
				{streaming ? (
					<>
						── <span style={{ color: c("brandMid"), fontWeight: 700 }}>✦</span>{" "}
						<span style={{ color: c("muted") }}>Streaming reply</span> <span style={{ color: c("dim") }}>(4s)</span>{" "}
						────────────────────────────
					</>
				) : (
					<>
						╭─ <span style={{ color: c("accent") }}>octocode</span> ─────────────────────────────────────────╮
					</>
				)}
			</div>
		</div>
	);
}

function PageLayout({ palette, variant }: StoryContext) {
	const color = (name: string) => tokenColor(name, palette);
	const rows: readonly (readonly [string, string, string])[] = [
		["Theme", `octocode-${palette}`, "4.5:1 AA verified"],
		["Motion", "shared 16 Hz ceiling", "0 B/s idle PTY"],
		["Overlays", "60 / 84 / 110 cols", "rounded ╭─╮ chrome"],
	];
	const section: CSSProperties = { borderTop: `1px solid ${color("borderMuted")}`, paddingTop: 8, marginTop: 12 };
	return (
		<div>
			<h2 style={{ margin: 0, color: color("accent"), fontSize: 18 }}>Design System Contract</h2>
			<div style={section}>
				<h3 style={{ margin: "0 0 6px", color: color("mdHeading"), fontSize: 14 }}>Runtime Guarantees</h3>
				{rows.map(([label, value, detail]) => (
					<div key={label} style={{ display: "flex", gap: 12, fontSize: 13, marginBottom: 4 }}>
						<span style={{ width: 90, color: color("muted") }}>{label}</span>
						<span>{value}</span>
						<span style={{ marginLeft: "auto", color: color("dim"), fontSize: 12 }}>{detail}</span>
					</div>
				))}
			</div>
			{variant === "with-notes" && (
				<p style={{ ...section, color: color("dim"), fontSize: 12 }}>
					Every surface routes glyphs through GlyphSet and colors through Theme tokens (`MAX_GLYPH_LITERALS = 14`).
				</p>
			)}
		</div>
	);
}

/** Matches `MOTION` in `packages/common/src/terminal-design.ts`. */
const TIMINGS = [
	["fadeFrameMs", 40, "Border/tone fade frame"],
	["bannerFrameMs", 64, "Startup banner reveal frame"],
	["snakeFrameMs", 80, "Compaction / indexing snake"],
	["phaseFrameMs", 110, "Running light ◐◓◑◒"],
	["shimmerFrameMs", 120, "Thinking label light sweep"],
	["pulseFrameMs", 140, "First-token pulse ·∙•●•∙"],
	["sparkleFrameMs", 160, "Streaming border sparkle"],
	["spinnerMs", 200, "Braille tool spinner & glow step"],
	["spinnerDelayMs", 200, "Hide spinner on <200ms work"],
	["fadeMs", 240, "State color transition"],
	["flashMs", 450, "Done/failed quadratic settle glow"],
	["unfocusedDecorMs", 500, "Unfocused window cadence"],
	["bannerRevealMs", 600, "One-time startup wordmark reveal"],
	["tickMs", 1000, "Elapsed & countdown second turn"],
	["shimmerPeriodMs", 2000, "Full shimmer cycle"],
] as const;

function MotionTimings({ palette, variant }: StoryContext) {
	const scale = variant === "slow" ? 2 : 1;
	return (
		<div style={{ fontSize: 12, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}>
			{TIMINGS.map(([name, ms, desc]) => (
				<div key={name} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
					<span style={{ width: 145 }}>{name}</span>
					<span
						style={{
							height: 8,
							width: Math.max(6, Math.min(220, (ms * scale) / 8)),
							borderRadius: 4,
							background: tokenColor("accent", palette),
						}}
					/>
					<span style={{ width: 68, color: tokenColor("muted", palette) }}>{ms * scale} ms</span>
					<span style={{ color: tokenColor("dim", palette), fontFamily: "system-ui, sans-serif" }}>{desc}</span>
				</div>
			))}
		</div>
	);
}

export const STORIES: readonly Story[] = [
	{
		id: "smart-timeline",
		category: "Flows",
		title: "Smart timeline & turns",
		variants: ["streaming", "settled"],
		render: (c) => <SmartTimeline {...c} />,
	},
	{
		id: "loaders",
		category: "Motion",
		title: "Loaders & BrandRamp",
		variants: ["default"],
		render: (c) => <LoadersAndBrand {...c} />,
	},
	{
		id: "motion",
		category: "Motion",
		title: "Motion timings",
		variants: ["default", "slow"],
		render: (c) => <MotionTimings {...c} />,
	},
	{
		id: "state-lights",
		category: "Primitives",
		title: "State lights & marks",
		variants: ["default", ...Object.keys(LIGHT_STATES)],
		render: (c) => <StateLights {...c} />,
	},
	{
		id: "badges",
		category: "Primitives",
		title: "Semantic tones",
		variants: ["default", ...TONES],
		render: (c) => <Badges {...c} />,
	},
	{
		id: "page",
		category: "Layout",
		title: "Page chrome & scales",
		variants: ["default", "with-notes"],
		render: (c) => <PageLayout {...c} />,
	},
	{
		id: "tokens",
		category: "Theme",
		title: "All 61 theme tokens",
		variants: ["default"],
		render: (c) => <ThemeTokens palette={c.palette} />,
	},
];

export function storyFrameStyle(palette: PaletteName, size: GallerySize): CSSProperties {
	return {
		width: size.width,
		height: size.height,
		maxWidth: "100%",
		overflow: "auto",
		boxSizing: "border-box",
		padding: 16,
		borderRadius: 6,
		background: SURFACE[palette].background,
		color: SURFACE[palette].text,
	};
}
