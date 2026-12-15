import type { CSSProperties } from "react";
import { contrastRatio, type PaletteName, resolveColor, SURFACE, THEME_TOKENS, TOKEN_GROUPS } from "./tokens.ts";

const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(270px, 1fr))", gap: 8 };

/** Every theme token of `palette` (all 61 tokens) grouped by category with live WCAG contrast badge. */
export function ThemeTokens({ palette }: { palette: PaletteName }) {
	const surface = SURFACE[palette];
	const borderSoft = resolveColor("lineSoft", palette);
	return (
		<div style={{ background: surface.background, color: surface.text, padding: 12, borderRadius: 6 }}>
			{TOKEN_GROUPS.map((group) => (
				<section key={group} style={{ marginBottom: 16 }}>
					<h3 style={{ margin: "0 0 8px", fontSize: 12, textTransform: "uppercase", letterSpacing: 0.6, opacity: 0.8 }}>
						{group}
					</h3>
					<div style={grid}>
						{THEME_TOKENS.filter((token) => token.group === group).map((token) => {
							const slot = group === "background" ? "bg" : "fg";
							const value = resolveColor(token[palette], palette, slot);
							const ratio = contrastRatio(value, surface.background);
							return (
								<div
									key={token.name}
									style={{
										display: "flex",
										gap: 10,
										alignItems: "center",
										padding: "6px 8px",
										borderRadius: 6,
										border: `1px solid ${borderSoft}33`,
									}}
								>
									<span
										aria-hidden
										style={{
											width: 26,
											height: 26,
											flex: "none",
											borderRadius: 5,
											background: value,
											border: `1px solid ${borderSoft}`,
										}}
									/>
									<span style={{ minWidth: 0, flex: 1 }}>
										<div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "baseline" }}>
											<code style={{ fontSize: 12, fontWeight: 600 }}>{token.name}</code>
											<code style={{ fontSize: 10, opacity: 0.72 }}>
												{value} {slot === "fg" ? `· ${ratio.toFixed(1)}:1` : ""}
											</code>
										</div>
										<div style={{ fontSize: 11, opacity: 0.72 }}>{token.usage}</div>
									</span>
								</div>
							);
						})}
					</div>
				</section>
			))}
		</div>
	);
}
