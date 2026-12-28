import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { contentText } from "./util.ts";

/** The skill blocks in a conversation: which skills a message shows or loaded (`compaction/loaded-skills.ts` summarizes them). */

/** The compaction `details` key that carries the skills into the next summary; a tool result lists the skills it delivered under it too. */
export const LOADED_SKILLS_DETAILS = "loadedSkills";
export const RESTORED_SKILLS_TYPE = "octocode-restored-skills";

export interface LoadedSkill {
	name: string;
	location: string;
	/** Compactions since the skill was last loaded; absent when the span the latest summary replaced loaded it. */
	idle?: number;
}

/**
 * A skill Octocode expanded into the user message (`/skill:name args` becomes `<skill name="…" location="…">body</skill>`
 * then the args).
 */
export const SKILL_BLOCK = /<skill name="([^"\n]*)" location="([^"\n]*)">\n[\s\S]*?\n<\/skill>/g;

/** The skills whose whole text `text` holds (a `SKILL_BLOCK`); a catalog line naming a skill and its file is not one. */
export function skillBlocksIn(text: string): Set<string> {
	return new Set([...text.matchAll(SKILL_BLOCK)].map(([, name]) => name));
}

/** Complete blocks visible to the model; recovery pointers and cut excerpts are not complete instructions. */
export function* shownSkillBlocks(messages: readonly unknown[]): IterableIterator<RegExpMatchArray> {
	for (const message of messages) {
		if (!isRecord(message) || message.isError === true) continue;
		// Other tools may quote markup. Only a first-use delivery carries a skill outside the skill tool.
		if (message.role === "custom" && message.customType !== RESTORED_SKILLS_TYPE) continue;
		if (!["user", "toolResult", "custom"].includes(String(message.role))) continue;
		const carried = message.role === "toolResult" && message.toolName !== "skill" ? skillsOf(message) : undefined;
		if (carried?.length === 0) continue;
		const cut = isRecord(message.details) && Array.isArray(message.details.cut) ? message.details.cut : [];
		for (const block of contentText(message.content).matchAll(SKILL_BLOCK)) {
			if (cut.includes(block[1])) continue;
			if (carried && !carried.some(({ name, location }) => name === block[1] && location === block[2])) continue;
			yield block;
		}
	}
}

/** Names of the complete skill bodies visible to the model. */
export function shownSkills(messages: readonly unknown[]): Set<string> {
	const shown = new Set<string>();
	for (const [, name] of shownSkillBlocks(messages)) shown.add(name);
	return shown;
}

/** A skill that fits one Recovery bullet: `splitSummary` removes that section by its one-line shape. */
export function isLoadedSkill(value: unknown): value is LoadedSkill {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		value.name !== "" &&
		!value.name.includes("\n") &&
		typeof value.location === "string" &&
		value.location !== "" &&
		!value.location.includes("\n") &&
		(value.idle === undefined || (typeof value.idle === "number" && Number.isInteger(value.idle) && value.idle >= 0))
	);
}

/**
 * The skills `message` loaded: a successful `skill` result (its details name the file), a result that carried a skill
 * to the model (`details.loadedSkills`, as `skill/first-use.ts` does), or a `/skill:` block in a user message.
 */
export function skillsOf(message: unknown): LoadedSkill[] {
	if (!isRecord(message)) return [];
	if (message.role === "toolResult") {
		if (message.isError === true || !isRecord(message.details)) return [];
		const carried = message.details[LOADED_SKILLS_DETAILS];
		if (Array.isArray(carried)) return carried.filter(isLoadedSkill).map(({ name, location }) => ({ name, location }));
		return message.toolName === "skill" && isLoadedSkill(message.details)
			? [{ name: message.details.name, location: message.details.location }]
			: [];
	}
	if (message.role !== "user" && !(message.role === "custom" && message.customType === RESTORED_SKILLS_TYPE)) return [];
	return [...contentText(message.content).matchAll(SKILL_BLOCK)].map(([, name, location]) => ({ name, location }));
}
