import type { FeatureSetup } from "../../core/features/index.ts";
import { LOADED_SKILLS_DETAILS, shownSkills, skillBlocksIn } from "../shared/skill-blocks.ts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import type { SkillCatalog } from "./catalog.ts";
import { loadSkill } from "./load.ts";
import { recordSkillLoads } from "../shared/skill-usage.ts";
import { contextMessages } from "../shared/context-messages.ts";

/**
 * A skill whose rules the model needs before it first uses a tool. The first successful use in a session delivers the
 * skill the way the `skill` tool would, appended to that tool's result, unless the session already holds it: loaded by
 * the `skill` tool or `/skill:`, inlined in the task or the system prompt, or delivered here. The result lists it under
 * `details.loadedSkills`, so compaction names it afterwards like any loaded skill. The tool has run by then: the skill
 * governs the next briefing, item or merge, and prompt text no longer has to say "load it first".
 */
interface FirstUse {
	tool: string;
	skill: string;
	/** Whether this call of the tool is the use the skill covers. */
	covers: (input: Record<string, unknown>) => boolean;
}

/** The coordinator's skill a first child task delivers; the main policy leaves the child-report rules to it. */
export const SUBAGENTS_SKILL = "octocode-subagents";

/** An `add` that only records finished work (`completion` on every entry): there is nothing left to work or groom. */
function recordsOnly(input: Record<string, unknown>): boolean {
	const entries = Array.isArray(input.items) ? input.items : [];
	return input.op === "add" && entries.length > 0 && entries.every((entry) => asRecord(entry).completion !== undefined);
}

const FIRST_USES: readonly FirstUse[] = [
	// Starting a child, a resume included; messaging, coordinating and the external tools do not brief one.
	{ tool: "agent", skill: SUBAGENTS_SKILL, covers: () => true },
	{
		tool: "backlogPlan",
		skill: "octocode-backlog",
		covers: (input) => (input.op === "add" || input.op === "edit") && !recordsOnly(input),
	},
];

export function registerSkillFirstUse(api: FeatureSetup, catalog: SkillCatalog): void {
	// Results of one message are recorded after all of them ran: this session's deliveries bridge that gap.
	let delivered: { sessionId: string; batch: string | undefined; names: Set<string> } | undefined;
	api.bus.on("agent_end", async () => {
		delivered = undefined;
	});
	api.bus.on("session_compact", async () => {
		delivered = undefined;
	});
	api.bus.on("tool_result", async (event, ctx) => {
		if (event.isError || event.parentToolCallId) return undefined;
		const use = FIRST_USES.find((candidate) => candidate.tool === event.toolName && candidate.covers(event.input));
		if (!use) return undefined;
		const sessionId = ctx.sessionManager.getSessionId();
		// Permission records may move the session leaf between sibling results. Only
		// the assistant entry that launched the tools identifies their batch.
		const messages = contextMessages(ctx);
		const batch = messages.findLast(({ message }) => asRecord(message).role === "assistant")?.id;
		if (delivered?.sessionId !== sessionId || delivered.batch !== batch)
			delivered = { sessionId, batch, names: new Set() };
		if (
			delivered.names.has(use.skill) ||
			shownSkills(messages.map(({ message }) => message)).has(use.skill) ||
			skillBlocksIn(ctx.getSystemPrompt()).has(use.skill)
		)
			return undefined;
		// A session that cannot load the skill (not installed, or reserved for the user) has nothing to deliver.
		const entry = catalog
			.refresh({ allowStale: false })
			.find((candidate) => candidate.skill.name === use.skill && !candidate.skill.disableModelInvocation);
		if (!entry) return undefined;
		const { block, details } = loadSkill(entry, sessionId, ctx.cwd);
		delivered.names.add(use.skill);
		recordSkillLoads(sessionId, [entry.file]);
		return {
			// Keep the model-only block separate and last. visibleToolResult pairs it with
			// loadedSkills on both live results and persisted toolResult messages.
			content: [...event.content, { type: "text" as const, text: block }],
			details: {
				...asRecord(event.details),
				[LOADED_SKILLS_DETAILS]: [{ name: details.name, location: details.location }],
			},
			...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
		};
	});
}
