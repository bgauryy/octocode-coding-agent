/**
 * The startup status strip as data: one entry per kind the session loaded (`Context`, `Skills`, `Keys`, `Settings`), then
 * the model, each with a state, a count and the line ctrl+o shows. The listing draws the same kinds
 * rows (`interactive-mode/loaded-resources.ts`); a terminal client draws these.
 */

import { clipText } from "@octocodeai/octocode-common/clip";
import type { TerminalHostMeta } from "@octocodeai/octocode-contracts";
import type { AgentSession } from "../agent-session.ts";
import { projectContextOf } from "../context-budget.ts";
import { activeEntries, problemSummary, sourceSummary } from "../discovery/context-view.ts";
import { skillListingBudgetChars, skillListingChars } from "../skills/listing-budget.ts";
import { loadedContextView } from "./loaded-context.ts";

export type StripEntry = NonNullable<NonNullable<TerminalHostMeta["startup"]>["strip"]>[number];

/** The kinds the collapsed strip draws; the rest (agents, prompts, themes, code that does not run) are for the expanded listing. */
const LABELS: Readonly<Record<string, string>> = {
	context: "Context",
	skill: "Skills",
	keybinding: "Keys",
	setting: "Settings",
};

export function startupStrip(session: AgentSession): StripEntry[] {
	const loader = session.resourceLoader;
	const skills = loader.getSkills().skills;
	const view = loadedContextView(
		{ session, sessionManager: session.sessionManager, settingsManager: session.settingsManager },
		skills,
	);
	const model = session.model;
	const budget = skillListingBudgetChars(model?.contextWindow, model);
	const chars: Record<string, number> = {
		context: projectContextOf(session.systemPrompt ?? "")?.length ?? 0,
		skill: skillListingChars(skills),
	};
	const entries: StripEntry[] = [];
	for (const group of view.groups) {
		const label = LABELS[group.id];
		const count = activeEntries(group).length;
		if (!label || count === 0) continue;
		const problems = problemSummary(group);
		const over = (chars[group.id] ?? 0) > budget;
		const state = over || /duplicate|not trusted/.test(problems) ? "attention" : "ready";
		entries.push({
			label,
			state,
			...(count === 1 && state === "ready" ? {} : { count: clipText(String(count), 16) }),
			detail: clipText([sourceSummary(group), problems].filter(Boolean).join(" · "), 400),
		});
	}
	entries.push({
		label: "Model",
		state: model ? "ready" : "attention",
		detail: clipText(model ? `${model.id} · /model · /providers` : "none selected · /providers", 400),
	});
	return entries;
}
