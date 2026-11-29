import type { CSSProperties } from "react";
import { type PaletteName, resolveColor, SURFACE, THEME_TOKENS, TOKEN_GROUPS } from "./tokens.ts";

const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 8 };

/** Every theme token of `palette` grouped by category: swatch, name, value and usage. */
export function ThemeTokens({ palette }: { palette: PaletteName }) {
	const surface = SURFACE[palette];
	return (
		<div style={{ background: surface.background, color: surface.text, padding: 12, borderRadius: 6 }}>
			{TOKEN_GROUPS.map((group) => (
				<section key={group} style={{ marginBottom: 14 }}>
					<h3 style={{ margin: "0 0 6px", fontSize: 13, textTransform: "capitalize" }}>{group}</h3>
					<div style={grid}>
						{THEME_TOKENS.filter((token) => token.group === group).map((token) => {
							const value = resolveColor(token[palette], palette);
							return (
								<div key={token.name} style={{ display: "flex", gap: 8, alignItems: "center" }}>
									<span
										aria-hidden
										style={{
											width: 24,
											height: 24,
											flex: "none",
											borderRadius: 4,
											background: value,
											border: `1px solid ${resolveColor("lineSoft", palette)}`,
										}}
									/>
									<span style={{ minWidth: 0 }}>
										<code style={{ fontSize: 12 }}>{token.name}</code>{" "}
										<code style={{ fontSize: 11, opacity: 0.7 }}>{value}</code>
										<div style={{ fontSize: 11, opacity: 0.7 }}>{token.usage}</div>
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
