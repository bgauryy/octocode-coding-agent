import { asRecord, isRecord } from "@octocodeai/octocode-contracts/guards";

/**
 * First-use delivery appends one standalone skill to the tool's own content and records
 * its identity for compaction. Only omit that exact trailing block from the UI copy.
 * The model, session log and compaction all keep the original result.
 */
export function visibleToolResult(result: unknown): Record<string, unknown> {
	const value = asRecord(result);
	const { content, details } = value;
	if (!Array.isArray(content) || content.length < 2 || !isRecord(details)) return value;
	const { loadedSkills } = details;
	// An explicit skill batch owns its output, even if it contains exactly one skill.
	if (Array.isArray(details.skills)) return value;
	if (!Array.isArray(loadedSkills) || loadedSkills.length !== 1 || !isRecord(loadedSkills[0])) return value;
	const { name, location } = loadedSkills[0];
	const last = content.at(-1);
	if (
		typeof name !== "string" ||
		typeof location !== "string" ||
		!isRecord(last) ||
		last.type !== "text" ||
		typeof last.text !== "string" ||
		!last.text.startsWith(`<skill name="${name}" location="${location}">\n`) ||
		!last.text.endsWith("\n</skill>")
	)
		return value;
	const visible = { ...details };
	delete visible.loadedSkills;
	return { ...value, content: content.slice(0, -1), details: visible };
}
