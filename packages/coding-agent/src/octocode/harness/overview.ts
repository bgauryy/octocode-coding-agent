import type { Theme } from "../../theme/theme.ts";
import { cursorMark } from "../../theme/theme-tui-helpers.ts";
import type { InventoryItem } from "./inventory.ts";
import { fitCell } from "../../theme/columns.ts";
import { mcpItemFootprint, mcpItemHealth } from "./mcp-items.ts";
import { skillItemFootprint } from "./picker-preview.ts";
import { HARNESS_SECTIONS, ITEM_SECTIONS, type ItemSection, sectionItems } from "./sections.ts";

export interface OverviewRow {
	section: ItemSection;
	title: string;
	on: number;
	off: number;
	/** Items whose `withReviewState` badge says `/security` has not decided them yet. */
	waiting: number;
	/** Enabled MCP servers in a failed/error state. */
	failed?: number;
	/** Enabled MCP servers currently disconnected (lazy reconnect). */
	disconnected?: number;
	/** Total direct (always-in-prompt) tools across active enabled MCP servers. */
	directTools?: number;
	/** Total deferred (zero-prefix-cost) tools across active enabled MCP servers. */
	deferredTools?: number;
	/** Workspace/project skills that are currently switched off (available to enable). */
	unloadedWorkspaceSkills?: number;
	/** Enabled skills whose prompt-listed description exceeds the heavy threshold. */
	heavySkills?: number;
	/** Approximate total prompt-listing tokens across enabled skills. */
	skillListingTokens?: number;
}

/** One summary row per item section: switch counts, MCP health/footprint, skill footprint, and items waiting for `/security`. */
export function overviewRows(items: readonly InventoryItem[]): OverviewRow[] {
	return ITEM_SECTIONS.map((section) => {
		const own = sectionItems(items, section);
		const on = own.filter((item) => item.on).length;
		const row: OverviewRow = {
			section,
			title: HARNESS_SECTIONS[section].title,
			on,
			off: own.length - on,
			waiting: own.filter((item) => item.detail.startsWith("not checked")).length,
		};
		if (section === "mcp") {
			let failed = 0;
			let disconnected = 0;
			let directTools = 0;
			let deferredTools = 0;
			for (const item of own) {
				if (!item.on) continue;
				const health = mcpItemHealth(item);
				if (health.failed) failed++;
				else if (health.disconnected) disconnected++;
				if (health.withheld) continue;
				const { toolCount, exposure } = mcpItemFootprint(item);
				if (exposure === "direct") directTools += toolCount;
				else if (exposure === "deferred") deferredTools += toolCount;
			}
			row.failed = failed;
			row.disconnected = disconnected;
			row.directTools = directTools;
			row.deferredTools = deferredTools;
		} else if (section === "skills") {
			let unloadedWorkspaceSkills = 0;
			let heavySkills = 0;
			let skillListingTokens = 0;
			for (const item of own) {
				const footprint = skillItemFootprint(item);
				if (footprint.unloadedWorkspace) unloadedWorkspaceSkills++;
				if (!item.on) continue;
				skillListingTokens += footprint.approxTokens;
				if (footprint.heavy) heavySkills++;
			}
			row.unloadedWorkspaceSkills = unloadedWorkspaceSkills;
			row.heavySkills = heavySkills;
			row.skillListingTokens = skillListingTokens;
		}
		return row;
	});
}

function overviewParts(row: OverviewRow): {
	base: string;
	alert?: string;
	warn?: string;
	accent?: string;
	footprint?: string;
} {
	if (row.on + row.off === 0) return { base: "none yet" };
	const base = [
		`${row.on} on`,
		`${row.off} off`,
		...(row.waiting ? [`${row.waiting} waiting for /security`] : []),
	].join(" · ");
	const alert = row.failed ? `⚠ ${row.failed} failed` : undefined;
	const warnParts: string[] = [];
	if (row.disconnected) warnParts.push(`${row.disconnected} disconnected`);
	if (row.heavySkills) warnParts.push(`⚠ ${row.heavySkills} heavy desc`);
	const accent = row.unloadedWorkspaceSkills ? `${row.unloadedWorkspaceSkills} workspace off` : undefined;
	const footprintParts: string[] = [];
	if (row.directTools) {
		footprintParts.push(`${row.directTools} direct tool${row.directTools === 1 ? "" : "s"} in prompt`);
	}
	if (row.deferredTools) {
		footprintParts.push(`${row.deferredTools} deferred`);
	}
	if (row.skillListingTokens) {
		footprintParts.push(`~${row.skillListingTokens} listing tok`);
	}
	return {
		base,
		alert,
		warn: warnParts.length ? warnParts.join(" · ") : undefined,
		accent,
		footprint: footprintParts.length ? footprintParts.join(" · ") : undefined,
	};
}

export function overviewLine(row: OverviewRow, selected: boolean, theme: Theme): string {
	const title = fitCell(row.title, 11);
	const { base, alert, warn, accent, footprint } = overviewParts(row);
	const summary = [
		theme.fg("dim", base),
		...(alert ? [theme.fg("error", alert)] : []),
		...(warn ? [theme.fg("warning", warn)] : []),
		...(accent ? [theme.fg("accent", accent)] : []),
		...(footprint ? [theme.fg("dim", footprint)] : []),
	].join(theme.fg("dim", " · "));
	return `${cursorMark(selected)}${selected ? theme.bold(title) : title}${summary}`;
}
