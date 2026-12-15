import { useState } from "react";
import { STORIES, storyFrameStyle } from "./stories.tsx";
import { useGalleryStore } from "./store.ts";
import { PALETTE_NAMES, type PaletteName, resolveColor } from "./tokens.ts";

const SIZES = [
	{ label: "Narrow", width: 360, height: 360 },
	{ label: "Medium", width: 640, height: 420 },
	{ label: "Wide", width: 960, height: 560 },
] as const;

/** A standalone page that shows each design story as HTML (`#design`), synced with the Rust TUI design system. */
export function DesignGallery() {
	const { selectedComponent, selectedVariant, size, setComponent, setVariant, setSize } = useGalleryStore();
	const [palette, setPalette] = useState<PaletteName>("dark");
	const story = STORIES.find((candidate) => candidate.id === selectedComponent) ?? STORIES[0];
	if (!story) return null;
	const categories = [...new Set(STORIES.map((candidate) => candidate.category))];
	const accent = resolveColor("purple", palette);
	const activeVariant = story.variants.includes(selectedVariant) ? selectedVariant : (story.variants[0] ?? "default");
	return (
		<div style={{ display: "flex", minHeight: "100vh", fontFamily: "system-ui, sans-serif" }}>
			<nav aria-label="Components" style={{ width: 216, padding: 12, borderRight: "1px solid #8884" }}>
				{categories.map((category) => (
					<div key={category} style={{ marginBottom: 12 }}>
						<div style={{ fontSize: 11, textTransform: "uppercase", opacity: 0.6, marginBottom: 4 }}>{category}</div>
						{STORIES.filter((candidate) => candidate.category === category).map((candidate) => (
							<button
								key={candidate.id}
								type="button"
								aria-current={candidate.id === story.id}
								onClick={() => setComponent(candidate.id)}
								style={{
									display: "block",
									width: "100%",
									textAlign: "left",
									padding: "5px 8px",
									border: 0,
									borderRadius: 4,
									cursor: "pointer",
									background: candidate.id === story.id ? `${accent}33` : "transparent",
									color: "inherit",
								}}
							>
								{candidate.title}
							</button>
						))}
					</div>
				))}
			</nav>
			<main style={{ flex: 1, padding: 16 }}>
				<h1 style={{ fontSize: 18, margin: "0 0 12px" }}>{story.title}</h1>
				<div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 12, fontSize: 13 }}>
					<label>
						Variant{" "}
						<select value={activeVariant} onChange={(event) => setVariant(event.target.value)}>
							{story.variants.map((variant) => (
								<option key={variant} value={variant}>
									{variant}
								</option>
							))}
						</select>
					</label>
					<label>
						Size{" "}
						<select
							value={SIZES.find((candidate) => candidate.width === size.width)?.label ?? ""}
							onChange={(event) => {
								const next = SIZES.find((candidate) => candidate.label === event.target.value);
								if (next) setSize({ width: next.width, height: next.height });
							}}
						>
							{SIZES.map((candidate) => (
								<option key={candidate.label} value={candidate.label}>
									{candidate.label} ({candidate.width}×{candidate.height})
								</option>
							))}
						</select>
					</label>
					<label>
						Theme{" "}
						<select value={palette} onChange={(event) => setPalette(event.target.value as PaletteName)}>
							{PALETTE_NAMES.map((name) => (
								<option key={name} value={name}>
									octocode-{name}
								</option>
							))}
						</select>
					</label>
				</div>
				<div style={storyFrameStyle(palette, size)}>
					{story.render({
						palette,
						variant: activeVariant,
						size,
					})}
				</div>
			</main>
		</div>
	);
}
