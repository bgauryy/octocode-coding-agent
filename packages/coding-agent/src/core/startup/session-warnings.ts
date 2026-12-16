/**
 * Every startup warning source that does not need a UI, filed in the warnings registry: context and skill problems,
 * the feature loader's problems, the last crash and the tmux keyboard setup. The startup listing and the terminal
 * client's startup both call it, so neither loses a warning the other shows.
 */

import { APP_NAME } from "../../config.ts";
import { getWarningRegistry, type WarningRegistry } from "../application/warnings.ts";
import { contextFilesBudgetWarning } from "../context-budget.ts";
import { type CrashRecord, takeUnnotifiedCrash } from "../crash-log.ts";
import { keybindingProblems } from "../keybindings.ts";
import type { ResourceDiagnostic } from "../resource-loader.ts";
import { skillListingBudgetWarning } from "../skills/listing-budget.ts";
import type { AgentSession } from "../agent-session.ts";
import { checkTmuxKeyboardSetup } from "./tmux-check.ts";
import { getBuiltInCommandConflictDiagnostics } from "./command-conflicts.ts";
import { loadedContextView } from "./loaded-context.ts";
import { startupWarnings } from "./startup-warnings.ts";
import { reportFeatureProblems, reportStartupWarning, reportStartupWarnings } from "./warning-reports.ts";

export interface SessionWarningSources {
	registry?: WarningRegistry;
	/** The last crash not yet announced; the crash log by default. */
	takeCrash?: () => CrashRecord | undefined;
}

/** Files the session's context, skill, feature and crash warnings; resolves what an earlier listing filed and is gone. */
export function reportSessionStartupWarnings(session: AgentSession, sources: SessionWarningSources = {}): void {
	const registry = sources.registry ?? getWarningRegistry();
	const host = { session, sessionManager: session.sessionManager, settingsManager: session.settingsManager };
	const loader = session.resourceLoader;
	const skills = loader.getSkills();
	const startup = startupWarnings(loadedContextView(host, skills.skills), skills.diagnostics, keybindingProblems());
	// No listing is drawn here, so the budgets are warnings (the Node listing shows them as row states instead).
	const { systemPrompt, model } = session;
	const contextWindow = model?.contextWindow;
	const overBudget = skillListingBudgetWarning({ skills: skills.skills, contextWindow, model });
	const contextOver = contextFilesBudgetWarning({
		systemPrompt,
		files: loader.getAgentsFiles().agentsFiles,
		contextWindow,
		model,
	});
	reportStartupWarnings(
		[
			...startup.warnings,
			...(overBudget ? [{ text: overBudget.message, details: [] }] : []),
			...(contextOver ? [{ ...contextOver, source: "context" as const }] : []),
		],
		startup.duplicates,
		registry,
	);

	const features = loader.getFeatures();
	const featureDiagnostics: ResourceDiagnostic[] = [
		...features.errors.map((error) => ({ type: "error" as const, message: error.error, path: error.path })),
		...(features.warnings ?? []).map((warning) => ({
			type: "warning" as const,
			message: warning.warning,
			path: warning.path,
		})),
		...session.featureHost.getCommandDiagnostics(),
		...getBuiltInCommandConflictDiagnostics(session.featureHost),
	];
	reportFeatureProblems(featureDiagnostics, registry);

	const crash = (sources.takeCrash ?? takeUnnotifiedCrash)();
	if (crash?.kind === "host_exit") {
		const when = new Date(crash.timestamp).toLocaleString();
		const resume = crash.sessionId ? `${APP_NAME} --resume ${crash.sessionId}` : "/resume";
		reportStartupWarning(
			"crash:last",
			"crash",
			`The previous session ended abnormally on ${when}: ${crash.message} Resume it with \`${resume}\`. Run /bug to report it.`,
			"/resume",
			registry,
		);
	} else if (crash) {
		const when = new Date(crash.timestamp).toLocaleString();
		reportStartupWarning(
			"crash:last",
			"crash",
			`${APP_NAME} crashed on ${when} (${crash.message}). Run /bug to report it; the crash details are attached automatically.`,
			"/bug",
			registry,
		);
	}
}

/** Files the tmux keyboard warning when `check` has one (the setup is read from tmux, so this is asynchronous). */
export async function reportTmuxWarning(
	check: () => Promise<string | undefined> = checkTmuxKeyboardSetup,
	registry: WarningRegistry = getWarningRegistry(),
): Promise<void> {
	const warning = await check();
	if (warning) reportStartupWarning("terminal:tmux", "terminal", warning, undefined, registry);
}
