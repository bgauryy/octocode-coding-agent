/**
 * The startup warnings summary, drawn from the warnings registry: how many need attention (`⚠ 3 warnings ·
 * /warnings`) and, collapsed, the two most urgent (errors first, then the newest), those with a fix to run before
 * those without. Expanded (ctrl+o), every
 * entry is listed with its detail. Information entries (skipped duplicates) are neither counted nor listed. It
 * follows the registry, so a late report (an MCP server failing after startup) or a resolve redraws it in place.
 */

import type { WarningEntry, WarningInput, WarningSource } from "@octocodeai/octocode-contracts";
import { plural } from "@octocodeai/octocode-common/clip";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { type Component, truncateToWidth } from "@octocodeai/octocode-tui";
import type { AgentSessionRuntimeDiagnostic } from "../../../core/agent-session-services.ts";
import type { ContextWarning } from "../../../core/discovery/context-view.ts";
import type { ResourceDiagnostic } from "../../../core/resource-loader.ts";
import { getWarningRegistry, type WarningRegistry } from "../../../core/application/warnings.ts";
import { badge } from "../../../theme/page-kit.ts";
import { theme } from "../../../theme/theme.ts";
import type { Expandable } from "./types.ts";

/** How many actionable entries the collapsed summary names. */
const COLLAPSED_ENTRIES = 2;

const isActive = (entry: WarningEntry): boolean => !entry.resolved && entry.severity !== "info";

/** Errors before warnings; within a severity, the most recently seen first. */
const byUrgency = (a: WarningEntry, b: WarningEntry): number =>
	Number(b.severity === "error") - Number(a.severity === "error") || b.lastSeen - a.lastSeen;

/** The entries the collapsed summary names: active ones with a command to run, most urgent first. */
export function topActionable(entries: readonly WarningEntry[], limit = COLLAPSED_ENTRIES): WarningEntry[] {
	return entries
		.filter((entry) => isActive(entry) && entry.fix?.command)
		.sort(byUrgency)
		.slice(0, limit);
}

function entryLine(entry: WarningEntry): string {
	const status = badge(entry.severity === "error" ? "broken" : "attention");
	const command = entry.fix?.command ? theme.fg("dim", ` · ${sanitizeTerminalText(entry.fix.command)}`) : "";
	return `  ${theme.fg(status.tone, status.glyph)} ${sanitizeTerminalText(entry.title)}${command}`;
}

export class WarningSummary implements Component, Expandable {
	private expanded: boolean;
	private readonly registry: WarningRegistry;
	private readonly stop: () => void;
	private readonly gap: boolean;

	/** With `gap`, a summary that has something to say opens with a blank line, as a block of the listing does. */
	constructor(
		expanded: boolean,
		requestRender?: () => void,
		registry: WarningRegistry = getWarningRegistry(),
		gap = false,
	) {
		this.expanded = expanded;
		this.registry = registry;
		this.gap = gap;
		this.stop = registry.onChange(() => requestRender?.());
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const active = this.registry.list().filter(isActive);
		if (active.length === 0) return [];
		const cut = (line: string) => truncateToWidth(line, Math.max(1, width), "…");
		const head = theme.fg("warning", `${badge("attention").glyph} ${plural(active.length, "warning")}`);
		const lines = [...(this.gap ? [""] : []), cut(`${head}${theme.fg("dim", " · /warnings")}`)];
		if (!this.expanded) {
			// The entries with a fix come first; slots they leave free name the most urgent of the others.
			const named = topActionable(active);
			const others = active.filter((entry) => !named.includes(entry)).sort(byUrgency);
			const shown = [...named, ...others].slice(0, COLLAPSED_ENTRIES);
			return [...lines, ...shown.map((entry) => cut(entryLine(entry)))];
		}
		for (const entry of [...active].sort(byUrgency)) {
			lines.push(cut(entryLine(entry)));
			for (const detail of entry.detail) lines.push(cut(theme.fg("dim", `    ${sanitizeTerminalText(detail)}`)));
		}
		return lines;
	}

	dispose(): void {
		this.stop();
	}
}

/** The command a startup warning names for its fix (`…; run /trust`), if any. */
const namedCommand = (text: string): string | undefined => /\brun (\/[a-z][\w-]*)\b/.exec(text)?.[1];

/** Per registry, the ids the startup listing reported last, so a reload resolves the causes that went away. */
const reportedAtStartup = new WeakMap<WarningRegistry, Set<string>>();

/**
 * Files the startup listing's warnings in the registry, one entry per line (`startup:<source>:<n>`), and the skipped
 * duplicates as information; entries a previous listing reported that this one does not are resolved.
 */
export function reportStartupWarnings(
	warnings: ReadonlyArray<ContextWarning & { source?: WarningSource }>,
	duplicates: readonly ContextWarning[],
	registry: WarningRegistry = getWarningRegistry(),
): void {
	const inputs: WarningInput[] = [
		...warnings.map((warning, index): WarningInput => {
			const source = warning.source ?? "skills";
			const command = namedCommand(warning.text);
			return {
				id: `startup:${source}:${index}`,
				source,
				severity: "warning",
				title: warning.text,
				detail: [...warning.details],
				...(command ? { fix: { command } } : {}),
			};
		}),
		...duplicates.map((duplicate, index): WarningInput => ({
			id: `startup:duplicate:${index}`,
			source: "skills",
			severity: "info",
			title: duplicate.text,
			detail: [...duplicate.details],
		})),
	];
	const current = new Set(inputs.map((input) => input.id));
	for (const id of reportedAtStartup.get(registry) ?? []) if (!current.has(id)) registry.resolve(id);
	reportedAtStartup.set(registry, current);
	for (const input of inputs) registry.report(input);
}

/** The registry id of the feature loader's problems at startup: one entry, its lines the detail. */
const FEATURE_PROBLEMS_ID = "features:feature:problems";

/** Files the feature loader's errors and warnings as one entry (`/harness` lists the features), or resolves it. */
export function reportFeatureProblems(
	diagnostics: readonly ResourceDiagnostic[],
	registry: WarningRegistry = getWarningRegistry(),
): void {
	if (diagnostics.length === 0) {
		registry.resolve(FEATURE_PROBLEMS_ID);
		return;
	}
	registry.report({
		id: FEATURE_PROBLEMS_ID,
		source: "features",
		severity: diagnostics.some((diagnostic) => diagnostic.type === "error") ? "error" : "warning",
		title: plural(diagnostics.length, "feature issue"),
		detail: diagnostics.map((diagnostic) => `${diagnostic.path ? `${diagnostic.path}: ` : ""}${diagnostic.message}`),
		fix: { command: "/harness" },
	});
}

/** Files one startup problem (`terminal:tmux`, `crash:last`, `routing:saved-default`) as a warning, with its fix command. */
export function reportStartupWarning(
	id: string,
	source: WarningSource,
	title: string,
	command?: string,
	registry: WarningRegistry = getWarningRegistry(),
): void {
	registry.report({ id, source, severity: "warning", title, detail: [], ...(command ? { fix: { command } } : {}) });
}

/** Files the session's startup diagnostics (an invalid settings file) as `settings` entries; information is shown. */
export function reportStartupDiagnostics(
	diagnostics: readonly AgentSessionRuntimeDiagnostic[],
	showStatus: (message: string) => void,
	registry: WarningRegistry = getWarningRegistry(),
): void {
	for (const [index, diagnostic] of diagnostics.entries()) {
		if (diagnostic.type === "info") {
			showStatus(diagnostic.message);
			continue;
		}
		registry.report({
			id: `settings:startup:${index}`,
			source: "settings",
			severity: diagnostic.type,
			title: diagnostic.message,
			detail: [],
		});
	}
}
