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

const TONES = ["success", "warning", "error", "muted"] as const;

function Badge({ tone, palette, label }: { tone: (typeof TONES)[number]; palette: PaletteName; label: string }) {
	const color = tokenColor(tone, palette);
	return (
		<span
			style={{
				color,
				border: `1px solid ${color}`,
				borderRadius: 999,
				padding: "1px 10px",
				fontSize: 12,
				marginRight: 8,
			}}
		>
			{label}
		</span>
	);
}

function Badges({ palette, variant }: StoryContext) {
	const tones = variant === "default" ? TONES : TONES.filter((tone) => tone === variant);
	return (
		<div>
			{tones.map((tone) => (
				<Badge key={tone} tone={tone} palette={palette} label={tone} />
			))}
		</div>
	);
}

function PageLayout({ palette, variant }: StoryContext) {
	const color = (name: string) => tokenColor(name, palette);
	const rows: readonly (readonly [string, string])[] = [
		["Theme", "octocode-dark"],
		["Motion", "reduced"],
		["Sessions", "12"],
	];
	const section: CSSProperties = { borderTop: `1px solid ${color("borderMuted")}`, paddingTop: 8, marginTop: 12 };
	return (
		<div>
			<h2 style={{ margin: 0, color: color("accent"), fontSize: 18 }}>Settings</h2>
			<div style={section}>
				<h3 style={{ margin: "0 0 6px", color: color("mdHeading"), fontSize: 14 }}>General</h3>
				{rows.map(([label, value]) => (
					<div key={label} style={{ display: "flex", gap: 12, fontSize: 13 }}>
						<span style={{ width: 90, color: color("muted") }}>{label}</span>
						<span>{value}</span>
					</div>
				))}
			</div>
			{variant === "with-notes" && (
				<p style={{ ...section, color: color("dim"), fontSize: 12 }}>Note: changes apply to new sessions.</p>
			)}
		</div>
	);
}

const LIGHT_STATES = {
	pending: ["dim", "○"],
	running: ["success", "●"],
	waiting: ["warning", "●"],
	done: ["muted", "●"],
	failed: ["error", "●"],
	stopped: ["error", "■"],
} as const;

function StateLights({ palette, variant }: StoryContext) {
	const entries = Object.entries(LIGHT_STATES).filter(([state]) => variant === "default" || state === variant);
	return (
		<div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
			{entries.map(([state, [role, glyph]]) => (
				<div key={state} style={{ textAlign: "center", fontSize: 12 }}>
					<span
						aria-hidden={true}
						style={{
							width: 22,
							height: 22,
							margin: "0 auto 4px",
							background: glyph === "○" ? "transparent" : tokenColor(role, palette),
							border: `2px solid ${tokenColor(role, palette)}`,
							borderRadius: glyph === "■" ? 4 : "50%",
						}}
					/>
					{state}
				</div>
			))}
		</div>
	);
}

const TIMINGS = [
	["loader frame", 80],
	["state fade", 150],
	["popover", 200],
	["toast", 3000],
] as const;

function MotionTimings({ palette, variant }: StoryContext) {
	const scale = variant === "slow" ? 2 : 1;
	return (
		<div style={{ fontSize: 12 }}>
			{TIMINGS.map(([name, ms]) => (
				<div key={name} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
					<span style={{ width: 100 }}>{name}</span>
					<span
						style={{
							height: 8,
							width: Math.max(8, (ms * scale) / 10),
							maxWidth: "60%",
							borderRadius: 4,
							background: tokenColor("accent", palette),
						}}
					/>
					<span style={{ color: tokenColor("muted", palette) }}>{ms * scale} ms</span>
				</div>
			))}
		</div>
	);
}

export const STORIES: readonly Story[] = [
	{
		id: "badges",
		category: "Primitives",
		title: "Badge tones",
		variants: ["default", ...TONES],
		render: (c) => <Badges {...c} />,
	},
	{
		id: "state-lights",
		category: "Primitives",
		title: "State lights",
		variants: ["default", ...Object.keys(LIGHT_STATES)],
		render: (c) => <StateLights {...c} />,
	},
	{
		id: "page",
		category: "Layout",
		title: "Page layout",
		variants: ["default", "with-notes"],
		render: (c) => <PageLayout {...c} />,
	},
	{
		id: "tokens",
		category: "Theme",
		title: "Theme tokens",
		variants: ["default"],
		render: (c) => <ThemeTokens palette={c.palette} />,
	},
	{
		id: "motion",
		category: "Theme",
		title: "Motion timings",
		variants: ["default", "slow"],
		render: (c) => <MotionTimings {...c} />,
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
