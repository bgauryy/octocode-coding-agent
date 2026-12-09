import {
	type Component,
	MouseRegion,
	Text,
	renderChanged,
	trackRenderChanges,
	truncateToWidth,
	visibleWidth,
} from "@octocodeai/octocode-tui";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { WAKE_TYPE, readWakeLines, type WakeLine } from "../../core/wake-entry.ts";
import type { FeatureSetup } from "../../core/features/index.ts";

export const wakeLines = readWakeLines;

const MARK = "\u26A1 woke";
const EMBEDDED_UUID_RE =
	/\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-(?:[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{0,4}(?:-[0-9a-f]{0,12})?(?:\.{3}|…)?)/gi;
const MESSAGE_LABEL_RE = /^message #(\d+) from ([^\s·]+)(.*)$/;

/** Replaces embedded full or truncated UUIDs with compact `#xxxxxxxx` short ids. */
export function sanitizeWakeText(text: string): string {
	return text.replace(EMBEDDED_UUID_RE, (_match, head: string) => `#${head.toLowerCase()}`);
}

/**
 * Collapses noisy wake labels for the compact single-line summary:
 * 1. Consecutive `message #<N> from <sender>` items from the same sender become `<count> messages from <sender> (#<first>–#<last>)`.
 * 2. Duplicate identical labels keep first-occurrence order with a ` ×<count>` suffix.
 */
export function summarizeWakeLabels(lines: readonly WakeLine[]): string[] {
	const grouped: string[] = [];
	let index = 0;
	while (index < lines.length) {
		const label = sanitizeWakeText(lines[index].label);
		const match = MESSAGE_LABEL_RE.exec(label);
		if (!match) {
			grouped.push(label);
			index++;
			continue;
		}
		const sender = match[2];
		const first = match[1];
		let last = first;
		let end = index + 1;
		while (end < lines.length) {
			const nextLabel = sanitizeWakeText(lines[end].label);
			const nextMatch = MESSAGE_LABEL_RE.exec(nextLabel);
			if (!nextMatch || nextMatch[2] !== sender) break;
			last = nextMatch[1];
			end++;
		}
		const count = end - index;
		grouped.push(count === 1 ? label : `${count} messages from ${sender} (#${first}\u2013#${last})`);
		index = end;
	}
	const counts = new Map<string, number>();
	const order: string[] = [];
	for (const label of grouped) {
		const prev = counts.get(label);
		if (prev === undefined) {
			counts.set(label, 1);
			order.push(label);
		} else {
			counts.set(label, prev + 1);
		}
	}
	return order.map((label) => {
		const count = counts.get(label) ?? 1;
		return count > 1 ? `${label} \u00D7${count}` : label;
	});
}

/** `⚡ woke · report jolly-reef done (B526) · job bash-5 exit 0 · +1 more`, as many events as the width holds. */
export function collapsedWakeRow(lines: readonly WakeLine[], width: number): string {
	const labels = summarizeWakeLabels(lines);
	for (let shown = labels.length; shown > 1; shown--) {
		const more = shown < labels.length ? ` \u00B7 +${labels.length - shown} more` : "";
		const text = `${[MARK, ...labels.slice(0, shown)].join(" \u00B7 ")}${more}`;
		if (visibleWidth(text) <= width) return text;
	}
	const more = labels.length > 1 ? ` \u00B7 +${labels.length - 1} more` : "";
	return truncateToWidth(`${MARK} \u00B7 ${labels[0] ?? ""}${more}`, width, "\u2026");
}

/** One summary per woken batch, with the route and payload on expansion. Never part of the model's context. */
class WakeRow implements Component {
	private readonly lines: readonly WakeLine[];
	private expanded: boolean;
	private detailText?: Text;
	private readonly dim: (text: string) => string;

	constructor(lines: readonly WakeLine[], expanded: boolean, dim: (text: string) => string) {
		this.lines = lines;
		this.expanded = expanded;
		this.dim = dim;
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		renderChanged(this);
	}

	render(width: number): string[] {
		const room = Math.max(1, width - 2);
		if (this.expanded) {
			if (!this.detailText) {
				const details = this.lines.flatMap((line) => [
					...(line.from ? [this.dim(`${line.kind} · ${sanitizeWakeText(line.from)} → this session`)] : []),
					sanitizeWakeText(line.label),
					...(line.data ? [sanitizeTerminalText(JSON.stringify(line.data, null, 2))] : []),
				]);
				this.detailText = new Text([this.dim(MARK), ...details].join("\n"), 1, 0);
			}
			return this.detailText.render(width);
		}
		return [`${width > 2 ? " " : ""}${this.dim(collapsedWakeRow(this.lines, room))}`];
	}

	/** A theme change repaints the row in the new colors. */
	invalidate(): void {
		this.detailText = undefined;
		renderChanged(this);
	}
}
trackRenderChanges(WakeRow.prototype);

/** The row as the transcript shows it: a left click flips this row, whatever the host's expand-all state was. */
function wakeRowComponent(lines: readonly WakeLine[], expanded: boolean, dim: (text: string) => string): Component {
	const row = new WakeRow(lines, expanded, dim);
	return new MouseRegion(row, (event) => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		row.setExpanded(!row.isExpanded());
		return { handled: true };
	});
}

/** Draws the `octocode-wake` entries the wake gate writes (`wake/gate.ts`). */
export function registerWakeRow(api: FeatureSetup): void {
	api.renderers.entry(WAKE_TYPE, (entry, options, theme) => {
		const lines = wakeLines(entry.data);
		return lines.length > 0 ? wakeRowComponent(lines, options.expanded, (text) => theme.fg("muted", text)) : undefined;
	});
}
