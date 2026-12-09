/** The loaded-context view: discovery joined with what the session's loaders loaded. */

import { getAgentDir } from "../../config.ts";
import type { AgentSession } from "../agent-session.ts";
import { collectContextView } from "../discovery/context-snapshot.ts";
import { type ContextView, type LoadedRef, sourceInfoLabel } from "../discovery/context-view.ts";
import type { Skill } from "../skills.ts";
import type { SourceInfo } from "../source-info.ts";

/** What the view reads of its host: the session, which owns the loaders, its folder and its settings. */
export type LoadedContextHost = {
	readonly session: Pick<AgentSession, "resourceLoader" | "promptTemplates">;
	readonly sessionManager: Pick<AgentSession["sessionManager"], "getCwd">;
	readonly settingsManager: Pick<AgentSession["settingsManager"], "isProjectTrusted" | "getSettings">;
};

export function loadedContextView(host: LoadedContextHost, skills: readonly Skill[]): ContextView {
	const loader = host.session.resourceLoader;
	const ref = (path: string, sourceInfo?: SourceInfo, name?: string): LoadedRef => ({
		path,
		...(name ? { name } : {}),
		label: sourceInfoLabel(sourceInfo),
	});
	const agentDir = getAgentDir();
	const systemPrompt = loader.getSystemPromptSource();
	return collectContextView({
		cwd: host.sessionManager.getCwd(),
		agentDir,
		projectTrusted: host.settingsManager.isProjectTrusted(),
		settings: host.settingsManager.getSettings(),
		loaded: {
			// Project instruction files come from the loader: discovery lists only the global one.
			context: loader.getAgentsFiles().agentsFiles.map((file) => ({ path: file.path, label: "project" })),
			systemPrompt: systemPrompt ? [{ path: systemPrompt.path, label: "path" }] : [],
			appendSystemPrompt: loader.getAppendSystemPromptSources().map((source) => ({ path: source.path, label: "path" })),
			skill: skills.map((skill) => ref(skill.filePath, skill.sourceInfo, skill.name)),
			prompt: host.session.promptTemplates.map((template) =>
				ref(template.filePath, template.sourceInfo, template.name),
			),
		},
	});
}
