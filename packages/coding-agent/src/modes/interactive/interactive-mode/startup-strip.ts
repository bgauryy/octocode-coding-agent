/**
 * The collapsed startup listing as one line: each kind that draws, with its state glyph and its count
 * (`Context ✓ · Skills ✓ 17 · MCP ✗ 2/4 · Model ✓`). Expanded (ctrl+o), the strip draws nothing and the full rows
 * ({@link ExpandedOnly} `LoadedRow`s) show instead.
 */

import { type Component, truncateToWidth } from "@octocodeai/octocode-tui";
import { badge, type BadgeState } from "../../../theme/page-kit.ts";
import { theme } from "../../../theme/theme.ts";
import type { LoadedRowSpec } from "./loaded-row.ts";
import type { Expandable } from "./types.ts";

const SEPARATOR = " · ";

/**
 * The count a strip entry shows: the row's own `stripCount`, else the count, left out when it is the one ready item
 * (`Context ✓`, but `Skills ✓ 17` and `Model ⚠ 1`).
 */
function stripCount(spec: LoadedRowSpec, state: BadgeState): string {
	if (spec.stripCount) return spec.stripCount();
	const count = spec.count();
	return count === 1 && state === "ready" ? "" : String(count);
}

export class StatusStrip implements Component, Expandable {
	private readonly specs: readonly LoadedRowSpec[];
	private expanded: boolean;

	constructor(specs: readonly LoadedRowSpec[], expanded: boolean) {
		this.specs = specs;
		this.expanded = expanded;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (this.expanded) return [];
		const parts = this.specs
			.filter((spec) => !spec.expandedOnly && (spec.count() > 0 || spec.showZero))
			.map((spec) => {
				const state = spec.state?.() ?? "ready";
				const status = badge(state);
				const count = stripCount(spec, state);
				return [
					theme.bold(theme.fg("mdHeading", spec.label)),
					theme.fg(status.tone, status.glyph),
					...(count ? [theme.fg("accent", count)] : []),
				].join(" ");
			});
		if (parts.length === 0) return [];
		return [truncateToWidth(parts.join(theme.fg("dim", SEPARATOR)), Math.max(1, width), "…")];
	}
}

/** A component drawn only while the startup listing is expanded; collapsed, the strip and the summary stand for it. */
export class ExpandedOnly implements Component, Expandable {
	private readonly inner: Component & Partial<Expandable> & { dispose?(): void };
	private expanded: boolean;

	constructor(inner: Component & Partial<Expandable> & { dispose?(): void }, expanded: boolean) {
		this.inner = inner;
		this.expanded = expanded;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.inner.setExpanded?.(expanded);
	}

	invalidate(): void {
		this.inner.invalidate();
	}

	render(width: number): string[] {
		return this.expanded ? this.inner.render(width) : [];
	}

	dispose(): void {
		this.inner.dispose?.();
	}
}
