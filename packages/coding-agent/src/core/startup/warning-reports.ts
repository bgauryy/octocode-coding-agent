/** Files the startup problems in the warnings registry: one entry per cause, so every UI lists the same ones. */

import type { WarningInput, WarningSource } from "@octocodeai/octocode-contracts";
import { plural } from "@octocodeai/octocode-common/clip";
import { getWarningRegistry, type WarningRegistry } from "../application/warnings.ts";
import type { AgentSessionRuntimeDiagnostic } from "../agent-session-services.ts";
import type { ContextWarning } from "../discovery/context-view.ts";
import type { ResourceDiagnostic } from "../resource-loader.ts";

/** The command a startup warning names for its fix (`…; run /trust`), if any. */
const namedCommand = (text: string): string | undefined => /\b[Rr]un (\/[a-z][\w-]*)\b/.exec(text)?.[1];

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
	registry.batch(() => {
		for (const id of reportedAtStartup.get(registry) ?? []) if (!current.has(id)) registry.resolve(id);
		reportedAtStartup.set(registry, current);
		for (const input of inputs) registry.report(input);
	});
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
	registry.batch(() => {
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
	});
}
