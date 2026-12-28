import fs from "node:fs";
import type { Api, Model } from "@octocodeai/octocode-ai";
import { childRunPromptCacheKey } from "../../core/cache-key-group.ts";
import { adoptSkillResourceSnapshot, type SkillResourceSnapshot } from "../../core/skill-resource-snapshot.ts";
import { renderPrompt } from "../../core/prompt-template.ts";
import type { SlashCommandInfo } from "../../core/slash-commands.ts";
import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import { subagentMayUse } from "../../core/skills/eligibility.ts";
import { stripFrontmatter } from "../../utils/frontmatter.ts";
import { recordSkillLoads } from "../shared/skill-usage.ts";
import type { Run } from "./claim.ts";
import { type AgentProfile, profileTools } from "./profiles.ts";

/**
 * Where a child's skills come from. Every child with a `skill` tool inherits this session's whole skill list through
 * that tool's description, so the declaration is the parent's whatever the task names. `names` are the skills the task
 * (or a lean profile) asks for: they ride in its task text, to load first (or inlined whole for a lean child, which has
 * no skill tool: `inline`). The profile's own skills (`roleSkills`) are inlined in its role section (`withRoleSkills`).
 */
export interface TaskSkillPlan {
	names?: string[];
	inline: boolean;
	roleSkills?: string[];
}

export function taskSkillPlan(
	profile: AgentProfile | undefined,
	requested: string[] | undefined,
	commands?: readonly SlashCommandInfo[],
): TaskSkillPlan {
	const inline = profile?.lean === true;
	// A role's skills are defaults: one this session cannot load (not installed, skills off) is left out rather than
	// failing the start. Skills the task names are the caller's choice and still fail when unknown.
	const loadable = commands && new Set(commands.filter((c) => c.source === "skill").map((c) => c.name));
	const fromRole = loadable ? profile?.skills?.filter((name) => loadable.has(name)) : profile?.skills;
	const names = requested ?? (inline ? (fromRole ?? []) : undefined);
	if (names !== undefined) return { names, inline };
	return fromRole?.length ? { inline, roleSkills: fromRole } : { inline };
}

/** Split skill names by whether a subagent may use them (`subagentMayUse`); a name no skill holds is eligible, as the launch leaves it to the snapshot. */
export function partitionChildSkills(
	names: readonly string[],
	skills: readonly { name: string; audience?: "coordinator"; disableModelInvocation?: boolean }[],
): { eligible: string[]; excluded: string[] } {
	const known = new Map(skills.map((skill) => [skill.name, skill]));
	const eligible: string[] = [];
	const excluded: string[] = [];
	for (const name of names) {
		const skill = known.get(name);
		(skill && !subagentMayUse(skill) ? excluded : eligible).push(name);
	}
	return { eligible, excluded };
}

type SnapshotSkill = ReturnType<typeof adoptSkillResourceSnapshot>["skills"][number];

/** One SKILL.md as a child reads it inlined: its body and where its references resolve. */
function inlineSkillBlock(skill: SnapshotSkill): string {
	const text = stripFrontmatter(fs.readFileSync(skill.filePath, "utf8")).trim();
	return `<skill name="${skill.name}" location="${skill.filePath}">\n${renderPrompt("system/skill-references.md", { dir: skill.baseDir })}\n\n${text}\n</skill>`;
}

/**
 * The profile a child starts with: its role prompt followed by the role's skills, inlined. The role section is cached and
 * the same for every child of the profile, so siblings share the text and none spends a turn loading it. A skill the
 * snapshot does not hold, or that a subagent may not use (`subagentMayUse`), is left out.
 */
export function withRoleSkills<T extends AgentProfile | undefined>(
	profile: T,
	names: readonly string[] | undefined,
	snapshot: SkillResourceSnapshot,
): T {
	if (!profile || !names?.length) return profile;
	const skills = adoptSkillResourceSnapshot(snapshot).skills;
	const blocks = partitionChildSkills(names, skills).eligible.flatMap((name) => {
		const skill = skills.find((candidate) => candidate.name === name);
		return skill ? [inlineSkillBlock(skill)] : [];
	});
	if (blocks.length === 0) return profile;
	const text = renderPrompt("subagent/role-skills.md", { blocks: blocks.join("\n\n") }).trim();
	return { ...profile, prompt: profile.prompt ? `${profile.prompt}\n\n${text}` : text };
}

/**
 * The task text for the skills the task names (`snapshot` holds only those): which to load first with the `skill` tool,
 * or each SKILL.md inlined for a lean child. Empty when there are none.
 */
export function taskSkillText(snapshot: SkillResourceSnapshot, inline: boolean): string {
	// Lean children must read the same captured file and reference root as a normal child adopting this snapshot.
	const skills = adoptSkillResourceSnapshot(snapshot).skills.filter(subagentMayUse);
	if (skills.length === 0) return "";
	return renderPrompt("subagent/task-skills.md", {
		names: inline ? "" : skills.map((skill) => skill.name).join(", "),
		blocks: inline ? skills.map(inlineSkillBlock).join("\n\n") : "",
	});
}

/**
 * Counts the skills a child receives inlined (`withRoleSkills`: its role's; `taskSkillText`: the task's, for a lean
 * child), once per child and skill. A resumed child holds them already; a child told to load a skill reads it through
 * the `skill` tool, which counts it. Called once at launch: the builders above only make text.
 */
export function recordInlinedSkills(
	session: string | { id: string; sessionId?: string },
	plan: Pick<TaskSkillPlan, "inline" | "roleSkills">,
	snapshots: { all: SkillResourceSnapshot; named?: SkillResourceSnapshot },
	resumed: boolean,
): void {
	if (resumed) return;
	const sessionId = typeof session === "string" ? session : (session.sessionId ?? session.id);
	const all = adoptSkillResourceSnapshot(snapshots.all).skills;
	const role = partitionChildSkills(plan.roleSkills ?? [], all).eligible.flatMap((name) =>
		all.filter((skill) => skill.name === name),
	);
	const named =
		plan.inline && snapshots.named ? adoptSkillResourceSnapshot(snapshots.named).skills.filter(subagentMayUse) : [];
	recordSkillLoads(
		sessionId,
		[...role, ...named].map((skill) => skill.filePath),
	);
}

/** What else fixes a child's prompt prefix: its tool selection, lean or read-only mode, and the MCP servers it registers. */
export interface PrefixVariant {
	tools?: string;
	lean?: boolean;
	readOnly?: boolean;
	mcpServers?: readonly string[];
}

/**
 * The prompt prefix a child shares with its siblings, for the stagger and the cache group: profile, model and the
 * variant (tools, mode, servers). Skills never change it: every sibling declares the parent's skill list. The variant is
 * hashed, so the key names no tool or server.
 */
export function prefixKey(role: string | undefined, model: string | undefined, variant: PrefixVariant = {}): string {
	const fixed = [
		variant.tools ?? "",
		variant.lean === true,
		variant.readOnly === true,
		[...(variant.mcpServers ?? [])].sort(),
	];
	return [role, model, sha256(JSON.stringify(fixed)).slice(0, 16)].join("\0");
}

/**
 * The key of a prefix group of children, without paths or task text. It names the prefix alone, not the parent session:
 * OpenAI says to "use a stable `prompt_cache_key` for requests that share a reusable prefix", and from GPT-5.6 on
 * "separate keys help prevent cache-hit probing across users", so a key per parent kept a new parent's children from
 * reading the instructions an earlier parent's children wrote
 * (https://developers.openai.com/api/docs/guides/prompt-caching, read 2026-11-19; `core/cache-key-group.ts`).
 */
export function childPromptCacheKey(prefix: string): string {
	return `octocode-child-${sha256(JSON.stringify([prefix])).slice(0, 48)}`;
}

/**
 * Puts `run` in its cache group: the key its process receives, and the stagger key it returns. Everything that fixes
 * the child's prompt prefix goes in, so children that cannot share an entry do not share a group; children of other
 * parent sessions with the same prefix share it. Where the key routes (`model` on OpenAI's API before GPT-5.6) the run
 * takes a shard of the group's key until `run.release` (`childRunPromptCacheKey`), and staggers only with the siblings
 * on its shard: a request on another key is routed elsewhere and cannot read the entry its first sibling wrote. With
 * no `model` the key is not sharded.
 */
export function childCacheGroup(run: Run, model?: Model<Api>): string {
	const prefix = prefixKey(run.identity.role, run.route.model ?? run.route.parent, {
		tools: profileTools(run.profile),
		lean: run.profile?.lean,
		readOnly: run.profile?.readOnly,
		mcpServers: [
			...Object.keys(run.identity.mcpServers ?? {}),
			...(run.identity.mcpOnly ?? []).map((name) => `only:${name}`),
		],
	});
	const group = childPromptCacheKey(prefix);
	const { key, shard, release } = childRunPromptCacheKey(group, model, run.identity.sessionId ?? run.identity.id);
	run.identity.promptCacheKey = key;
	const releaseRun = run.release;
	run.release = () => {
		release();
		releaseRun();
	};
	return shard === 0 ? prefix : `${prefix}\0${shard}`;
}
