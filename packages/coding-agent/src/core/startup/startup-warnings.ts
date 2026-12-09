/**
 * The startup warnings, one line each saying what is wrong and what to do (`details` are listed by ctrl+o): skill files
 * with problems, project items skipped for trust and keybinding entries the loader ignores. Skipped duplicates
 * (discovery's shadowed copies, then loader collisions of other names) are `duplicates`, information like the Codex
 * metadata `notes`: the same skill installed in two places is routine, not something to fix. Pure: the view in, lines out.
 */

import type { WarningSource } from "@octocodeai/octocode-contracts";
import { plural } from "@octocodeai/octocode-common/clip";
import { homeTilde } from "@octocodeai/octocode-common/home-tilde";
import type { ResourceDiagnostic } from "../diagnostics.ts";
import type { ContextView, ContextWarning } from "../discovery/context-view.ts";
import { skillFolder } from "../discovery/display-paths.ts";
import type { KeybindingProblem } from "../keybindings.ts";

/** A Codex `agents/openai.yaml` note: metadata this host reads but does not act on, information rather than a problem. */
const isCodexNote = (diagnostic: ResourceDiagnostic): boolean =>
	/[\\/]agents[\\/]openai\.yaml$/.test(diagnostic.path ?? "");

/** A startup warning and the registry source it is filed under (`skills` when unset). */
export type StartupWarning = ContextWarning & { source?: WarningSource };

/** A `N duplicate <kind> skipped…` line: copies skipped because another of the same name loads. */
const isDuplicateLine = (warning: ContextWarning): boolean => /^\d+ duplicate \S.*? skipped\b/.test(warning.text);

export function startupWarnings(
	view: ContextView,
	skillDiagnostics: readonly ResourceDiagnostic[],
	keybindings: readonly KeybindingProblem[],
): { warnings: StartupWarning[]; duplicates: ContextWarning[]; notes: ContextWarning[] } {
	const shadowedSkills = new Set(
		view.groups
			.filter((group) => group.id === "skill")
			.flatMap((group) => group.entries.filter((entry) => entry.state === "shadowed").map((entry) => entry.name)),
	);
	const collisions = skillDiagnostics.filter(
		(d) => d.type === "collision" && d.collision && !shadowedSkills.has(d.collision.name),
	);
	const notes = skillDiagnostics.filter(isCodexNote);
	const problems = skillDiagnostics.filter((d) => d.type !== "collision" && !isCodexNote(d));
	const line = (d: ResourceDiagnostic) => `${d.path ? `${homeTilde(d.path)}: ` : ""}${d.message}`;
	const warnings: StartupWarning[] = [...view.warnings];
	const winner = collisions[0]?.collision?.winnerPath;
	if (collisions.length > 0 && winner)
		warnings.push({
			text: `${plural(collisions.length, "duplicate skill", "duplicate skills")} skipped, kept ${skillFolder(winner)} (ctrl+o lists)`,
			details: collisions.map((d) => `${d.collision?.name}: ${homeTilde(d.collision?.loserPath ?? "")}`),
		});
	const problemFiles = new Set(problems.map((d) => d.path ?? d.message));
	if (problems.length > 0)
		warnings.push({
			text: `${plural(problemFiles.size, "skill file", "skill files")} with problems: invalid SKILL.md or folder (ctrl+o lists)`,
			details: problems.map(line),
		});
	for (const { path, problem } of keybindings)
		warnings.push({ text: `${homeTilde(path)}: ${problem}`, details: [], source: "settings" });
	return {
		warnings: warnings.filter((warning) => !isDuplicateLine(warning)),
		duplicates: warnings.filter(isDuplicateLine),
		notes:
			notes.length > 0
				? [
						{
							text: `${plural(notes.length, "Codex agents/openai.yaml file", "Codex agents/openai.yaml files")}: read and validated; this host does not use their metadata`,
							details: notes.map(line),
						},
					]
				: [],
	};
}
