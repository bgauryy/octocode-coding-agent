import type { Skill } from "../../agents/inproc.ts";

/** A group's opening or closing tag: `<core_skills>`, `</octocode_skills>`. */
const GROUP_TAG = /^<\/?\w+_skills>$/;
/** A group's shared folder: `root: <dir>`. Its skills are listed by folder name. */
const ROOT_LINE = /^root: (.+)$/;
/** A skill line: `<path or folder name>: <description>`; the first `: ` splits. */
const ENTRY_LINE = /^(\S+?): (.+)$/;

type ToolDef = { name?: string; description?: string };

/** The `skill` tool's description in a captured request's raw `tools` (OpenAI or Anthropic shape); empty when absent. */
export function skillToolDescription(raw: unknown): string {
	const tools = (raw as { tools?: unknown }).tools;
	if (!Array.isArray(tools)) return "";
	for (const tool of tools as (ToolDef & { function?: ToolDef })[]) {
		const def = tool.function ?? tool;
		if (def.name === "skill") return def.description ?? "";
	}
	return "";
}

/**
 * The skills the `skill` tool's description catalogs. A group with a `root:` line lists each skill by its folder name; a
 * group without one lists the full path `<dir>/<name>/SKILL.md`. The name is the skill's folder either way.
 */
export function parseSkillListing(skillToolText: string): Pick<Skill, "name" | "description">[] {
	const skills: Pick<Skill, "name" | "description">[] = [];
	let rooted = false;
	for (const raw of skillToolText.split("\n")) {
		const line = raw.trim();
		if (GROUP_TAG.test(line)) rooted = false;
		else if (ROOT_LINE.test(line)) rooted = true;
		else if (line) {
			const entry = ENTRY_LINE.exec(line);
			if (!entry) continue;
			const [, shown, description] = entry;
			const name = rooted ? shown.replace(/\/SKILL\.md$/, "") : (/([^/]+)\/SKILL\.md$/.exec(shown)?.[1] ?? "");
			if (name && !name.includes("/")) skills.push({ name, description });
		}
	}
	return skills;
}
