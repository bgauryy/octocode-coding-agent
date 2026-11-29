import { renderPrompt } from "../../core/prompt-template.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { carriedRecords } from "./saved-results.ts";
import {
	isLoadedSkill,
	LOADED_SKILLS_DETAILS,
	type LoadedSkill,
	RESTORED_SKILLS_TYPE,
	shownSkills,
	SKILL_BLOCK,
	skillBlocksIn,
	skillsOf,
} from "../shared/skill-blocks.ts";

export {
	LOADED_SKILLS_DETAILS,
	type LoadedSkill,
	RESTORED_SKILLS_TYPE,
	shownSkills,
	SKILL_BLOCK,
	skillBlocksIn,
	skillsOf,
};

/**
 * The skills loaded in the part of the conversation a summary replaces. A `skill` result is an ordinary tool result, so
 * compaction drops its instructions and nothing else says the skill was in use. Like the saved-results list, code names
 * them after the summary (one Recovery line of pointers) and keeps them in the compaction's `details.loadedSkills`, so
 * the next summary lists them again; the bodies of the most recently loaded ones come back after the compaction
 * (`restore-skills.ts`). A skill not loaded again across `SKILL_POINTER_COMPACTIONS` compactions leaves the list: the
 * work moved on from it, and a list that only grows crowds out what is current.
 */

/** A carried skill is dropped once this many compactions in a row summarized no load of it. */
export const SKILL_POINTER_COMPACTIONS = 2;

/**
 * What the next summary records: each skill `messages` loaded (once by name, a later load's path winning), after those
 * `carried` from the earlier summary, each one compaction older unless `messages` load it again; a carried skill that
 * reaches `SKILL_POINTER_COMPACTIONS` leaves.
 */
export function loadedSkills(messages: readonly unknown[], carried: readonly LoadedSkill[] = []): LoadedSkill[] {
	const found = new Map<string, LoadedSkill>(
		carried.map(({ name, location, idle }) => [name, { name, location, idle: (idle ?? 0) + 1 }]),
	);
	for (const message of messages) for (const skill of skillsOf(message)) found.set(skill.name, skill);
	return [...found.values()].filter((skill) => (skill.idle ?? 0) < SKILL_POINTER_COMPACTIONS);
}

/**
 * The skills the latest summary on `branch` carries: its record, then, for each later compaction that kept none (the
 * default summary), the skills it summarized, the carried ones one compaction older each time.
 */
export function carriedLoadedSkills(branch: readonly SessionEntry[]): LoadedSkill[] {
	const { recorded, stretches } = carriedRecords(branch, LOADED_SKILLS_DETAILS);
	let skills = recorded.filter(isLoadedSkill);
	for (const stretch of stretches) skills = loadedSkills(stretch, skills);
	return skills;
}

/** The Recovery line naming `skills` (by name: `skill` loads one by its name), or none. */
export function loadedSkillsLines(skills: readonly LoadedSkill[]): string[] {
	if (skills.length === 0) return [];
	return [renderPrompt("notices/recovery/loaded-skills.md", { skills: skills.map((skill) => skill.name).join(", ") })];
}
