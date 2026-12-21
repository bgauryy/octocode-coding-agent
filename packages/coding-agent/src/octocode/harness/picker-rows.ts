import { wrapTextWithAnsi } from "@octocodeai/octocode-tui";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { blockedReason, type SwitchScope } from "../../core/extensibility/switch.ts";
import type { Theme } from "../../theme/theme.ts";
import { cursorMark } from "../../theme/theme-tui-helpers.ts";
import { HOST_TITLES, type InventoryItem } from "./inventory.ts";
import { mcpItemHealth } from "./mcp-items.ts";
import { type OverviewRow, overviewRows } from "./overview.ts";
import { mcpPreviewLines, skillItemFootprint, skillPreviewLines } from "./picker-preview.ts";
import { HARNESS_SECTIONS, type HarnessSection, sectionCount, sectionOf } from "./sections.ts";

export type Row =
	| { type: "host"; title: string }
	| { type: "item"; item: InventoryItem }
	| { type: "section"; row: OverviewRow }
	/** The Skills section's last row: opens the add-from-a-folder page. */
	| { type: "add" };

/** The add row: cursor and label. */
export const addRowLine = (selected: boolean, t: Theme): string =>
	`${cursorMark(selected)}${t.fg("accent", "+ Add skill from a folder")}`;

/**
 * The rows a section lists. The Overview lists one row per section. Hooks and sources group under their
 * host's heading. A filter matches label, id and detail; without one, a hook shows only inside an open hook file.
 * `canAddSkill` ends an unfiltered Skills list with the add row.
 */
export function pickerRows(
	items: readonly InventoryItem[],
	section: HarnessSection,
	query: string,
	expanded: ReadonlySet<string>,
	canAddSkill = false,
): Row[] {
	if (section === "overview") return overviewRows(items).map((row) => ({ type: "section", row }));
	const matches = items.filter(
		(item) =>
			sectionOf(item) === section &&
			(query
				? [item.label, item.id, item.detail].some((text) => text.toLowerCase().includes(query))
				: item.kind !== "hook" || expanded.has(item.parents?.[0] ?? "")),
	);
	if (section === "skills") {
		const rows: Row[] = matches.map((item) => ({ type: "item", item }));
		return canAddSkill && !query ? [...rows, { type: "add" }] : rows;
	}
	if (section !== "hooks" && section !== "sources") return matches.map((item) => ({ type: "item", item }));
	return (Object.keys(HOST_TITLES) as InventoryItem["host"][]).flatMap((host) => {
		const own = matches.filter((item) => item.host === host);
		return own.length
			? [{ type: "host" as const, title: HOST_TITLES[host] }, ...own.map((item) => ({ type: "item" as const, item }))]
			: [];
	});
}

/** The section names across the top, the open one highlighted; counts show `…` while the inventory loads. */
export function sectionNav(items: readonly InventoryItem[], active: HarnessSection, ready: boolean, t: Theme): string {
	return (Object.keys(HARNESS_SECTIONS) as HarnessSection[])
		.map((section) => {
			const count = ready ? sectionCount(items, section) : "…";
			const label =
				section === "overview" ? HARNESS_SECTIONS[section].title : `${HARNESS_SECTIONS[section].title} (${count})`;
			return section === active ? t.fg("accent", t.bold(label)) : t.fg("muted", label);
		})
		.join(" · ");
}

/** The full-detail lines of one row, wrapped to `width`. */
export function itemDetailLines(
	item: InventoryItem,
	scope: SwitchScope,
	scopePath: string,
	width: number,
	hasTools: boolean,
): string[] {
	const reason = blockedReason(item, scope);
	const health = item.kind === "mcp" ? mcpItemHealth(item) : undefined;
	const skillFootprint = item.kind === "skill" ? skillItemFootprint(item) : undefined;
	const badgeParts: string[] = [];
	if (health?.failed) badgeParts.push(health.error ? "⚠ error" : "⚠ failed");
	else if (health?.needsAuth) badgeParts.push("⚠ sign-in required");
	else if (health?.disconnected) badgeParts.push("disconnected (lazy)");
	if (skillFootprint?.unloadedWorkspace) badgeParts.push("workspace (off)");
	if (skillFootprint?.heavy) badgeParts.push("⚠ heavy description");
	const badge = badgeParts.length ? ` · ${badgeParts.join(" · ")}` : "";
	const previewLines =
		item.kind === "mcp" ? mcpPreviewLines(item) : item.kind === "skill" ? skillPreviewLines(item) : [];
	return [
		`${item.label} · switch ${item.on ? "on" : "off"}${badge}`,
		...previewLines,
		item.detail,
		`ID: ${item.id}`,
		`Switch scope: ${scope} · writes ${scopePath}`,
		...(item.kind === "hook-file" || item.kind === "hook" ? ["Hook files: → opens handlers; ← closes them."] : []),
		...(hasTools
			? ["Enter or → opens this server's tools page in /mcp (exposure and who gets it); Space switches the server."]
			: []),
		...(reason ? [`Restriction: ${reason}`] : []),
	].flatMap((line) => wrapTextWithAnsi(sanitizeTerminalText(line), Math.max(1, width - 2)));
}

/** One list row: cursor, indentation, fold marker, switch box, label and a short brief. */
export function itemRowLine(
	item: InventoryItem,
	state: { selected: boolean; scope: SwitchScope; expanded: boolean },
	t: Theme,
): string {
	const health = item.kind === "mcp" ? mcpItemHealth(item) : undefined;
	const skillFootprint = item.kind === "skill" ? skillItemFootprint(item) : undefined;
	const box = item.locked
		? t.fg("warning", "[-]")
		: health?.failed
			? t.fg("error", "[x]")
			: health?.needsAuth
				? t.fg("warning", "[x]")
				: health?.disconnected
					? t.fg("muted", "[x]")
					: item.on
						? t.fg("success", "[x]")
						: t.fg("dim", "[ ]");
	const label = sanitizeTerminalText(item.label);
	const name = blockedReason(item, state.scope) ? t.fg("dim", label) : state.selected ? t.bold(label) : label;
	const brief =
		item.kind === "hook" ? (item.gate ? "gate" : "") : item.kind === "mcp" ? item.detail : item.detail.split(" · ")[0];
	const fold = item.kind === "hook-file" && !item.locked ? (state.expanded ? "▾ " : "▸ ") : "";
	let styledBrief = "";
	if (brief) {
		const cleanBrief = sanitizeTerminalText(brief);
		if (health?.failed || health?.needsAuth || health?.disconnected) {
			const tone = health.failed ? "error" : health.needsAuth ? "warning" : "muted";
			const sep = cleanBrief.indexOf(" — ");
			styledBrief =
				sep === -1
					? t.fg(tone, `  ${cleanBrief}`)
					: `${t.fg("dim", `  ${cleanBrief.slice(0, sep)}`)}${t.fg(tone, cleanBrief.slice(sep))}`;
		} else {
			styledBrief = t.fg("dim", `  ${cleanBrief}`);
		}
	}
	if (skillFootprint?.unloadedWorkspace) {
		styledBrief += t.fg("accent", `${styledBrief ? " · " : "  "}workspace (off)`);
	}
	if (skillFootprint?.heavy) {
		styledBrief += t.fg(
			"warning",
			`${styledBrief ? " · " : "  "}⚠ heavy description (~${skillFootprint.approxTokens} tok)`,
		);
	}
	return `${cursorMark(state.selected)}${"  ".repeat(item.depth)}${fold}${box} ${name}${styledBrief}`;
}
