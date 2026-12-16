import os from "node:os";
import { clipText } from "@octocodeai/octocode-common/clip";
import type { ResolvedAgentSpec } from "@octocodeai/octocode-contracts/config";
import { getNativeSkillsDir, getOctocodeSkillsDir } from "../../config.ts";
import type { ConfigContext } from "../../configuration/types.ts";
import { loadSkills } from "../../core/skills.ts";
import { splitThinkingSuffix } from "../../core/model-reference.ts";
import { withHarness } from "../shared/active-harness.ts";
import { agentEnabled, type HarnessDocument } from "../shared/harness-document.ts";
import { effectiveHarness } from "../harness-config/layers.ts";
import { childCatalog, childMcpDefer, generalServers } from "../subagents/general-defaults.ts";
import { partitionChildSkills } from "../subagents/task-skills.ts";
import { localResearchTools, mcpFloor, toolSets } from "../subagents/core-tools.ts";
import { matchesTool, selectedTools, toolList } from "../subagents/profile-tools.ts";
import {
	type AgentProfile,
	GENERAL_PROFILE,
	loadProfiles,
	profileExcludes,
	profileTools,
} from "../subagents/profiles.ts";
import { isModelTier, SUBAGENT_DEFAULT_TIER } from "../subagents/tier.ts";
import { subagentThinking } from "../subagents/thinking.ts";

/** The id of the user's own session; a child never takes it (`resolveAgents` skips a profile of that name). */
const MAIN_AGENT = "main";

const BUILT_IN = "built-in";
const MAIN_DESCRIPTION = "The session that answers the user: plans, delegates to subagents and merges their work.";
const GENERAL_DESCRIPTION = "A subagent started without a role: mixed work on the default tools and research skills.";

interface SkillFacts {
	name: string;
	audience?: "coordinator";
	disableModelInvocation: boolean;
}

/** Every skill the session could load (workspace, agent home, Octocode's own), by name. */
function loadedSkills(ctx: ConfigContext): SkillFacts[] {
	const dirs = [getNativeSkillsDir(), getOctocodeSkillsDir()].filter((dir): dir is string => Boolean(dir));
	const { skills } = loadSkills({ cwd: ctx.cwd, agentDir: ctx.agentDir, skillPaths: dirs, includeDefaults: true });
	return skills;
}

const cleanNames = (names: Iterable<string>, maxItems: number, maxLen = 256): string[] =>
	[...new Set(names)]
		.filter((name) => name.length > 0)
		.map((name) => clipText(name, maxLen))
		.sort((a, b) => a.localeCompare(b))
		.slice(0, maxItems);

/** The effective tool names of a child, each with the lists that supply it (from the same `profileTools` the launch uses). */
function childTools(profile: AgentProfile | undefined): ResolvedAgentSpec["tools"] {
	const effective = toolList(profileTools(profile));
	const removed = new Set(effective.filter((entry) => entry.startsWith("-")).map((entry) => entry.slice(1)));
	const excluded = profileExcludes(profile?.excludeTools);
	const own = new Set(toolList(profile?.tools).map((entry) => entry.replace(/^\+/, "")));
	const floor = profile?.lean ? [] : mcpFloor(selectedTools(profile?.tools));
	const { core, shell, leanFloor, defaultChild, mcpAccess } = toolSets();
	const sets: [string, readonly string[]][] = [
		["CORE_TOOLS", core],
		["SHELL_TOOLS", shell],
		["LEAN_FLOOR", profile?.lean ? leanFloor : []],
		["DEFAULT_CHILD_TOOLS", defaultChild],
		["MCP_ACCESS_TOOLS", mcpAccess],
		["mcpFloor", [...floor, ...(profile?.lean ? [] : localResearchTools())]],
	];
	const names = cleanNames(
		effective.map((entry) => entry.replace(/^\+/, "")).filter((name) => !name.startsWith("-") && !removed.has(name)),
		256,
	).filter((name) => !matchesTool(excluded, name) || core.includes(name));
	return names.map((name) => {
		const provenance = [
			...(own.has(name) ? ["profile"] : []),
			...sets.filter(([, list]) => list.includes(name)).map(([label]) => label),
		].slice(0, 8);
		return { name, provenance: provenance.length > 0 ? provenance : ["profile"] };
	});
}

function modelRoute(model: string | undefined, fallback?: string): ResolvedAgentSpec["model"] {
	const text = model ?? fallback;
	const split = text ? splitThinkingSuffix(text) : undefined;
	const base = split?.base ?? text;
	const thinking = split?.thinkingLevel ?? subagentThinking();
	if (!base) return { thinking };
	return isModelTier(base) ? { tier: base, thinking } : { model: clipText(base, 256), thinking };
}

function skillsOf(
	catalog: readonly string[] | undefined,
	preload: readonly string[] | undefined,
	skills: readonly SkillFacts[],
	catalogFrom?: string,
): ResolvedAgentSpec["skills"] {
	const listedNames = catalog ?? skills.map((skill) => skill.name);
	const preloaded = preload ?? [];
	const listedDecision = partitionChildSkills(listedNames, skills);
	const preloadDecision = partitionChildSkills(preloaded, skills);
	return {
		listed: cleanNames(listedDecision.eligible, 256),
		preload: preloadDecision.eligible
			.filter((name) => name.length > 0)
			.slice(0, 64)
			.map((name) => clipText(name, 256)),
		excludedCoordinatorOnly: cleanNames([...listedDecision.excluded, ...preloadDecision.excluded], 64),
		listedFrom: clipText(catalogFrom ?? (catalog ? "profile catalog" : "every eligible skill"), 256),
		preloadFrom: clipText(preload?.length ? "profile skills" : "none", 256),
	};
}

function childSpec(
	profile: AgentProfile | undefined,
	skills: readonly SkillFacts[],
	document: HarnessDocument,
): ResolvedAgentSpec {
	const id = clipText(profile?.name ?? GENERAL_PROFILE, 128) || GENERAL_PROFILE;
	const general = generalServers();
	const rawSource = profile ? (profile.source === "bundled" ? BUILT_IN : (profile.source ?? BUILT_IN)) : BUILT_IN;
	return {
		id,
		description: clipText(profile?.description ?? GENERAL_DESCRIPTION, 2048),
		source: clipText(rawSource, 256) || BUILT_IN,
		execution: profile?.lean ? "lean" : "specialist",
		model: profile ? modelRoute(profile.model) : modelRoute(undefined, SUBAGENT_DEFAULT_TIER),
		tools: childTools(profile),
		skills: profile
			? skillsOf(profile.catalog, profile.skills, skills)
			: skillsOf(childCatalog(undefined), undefined, skills, "harness document general.catalog"),
		mcp: profile?.lean
			? { servers: [], deferRoles: [], serversFrom: "lean: none", deferFrom: "none" }
			: {
					servers: cleanNames((profile ? profile.mcpServers : general) ?? [], 64),
					deferRoles: [...(childMcpDefer(profile) ?? [])]
						.filter((role) => role.length > 0)
						.slice(0, 32)
						.map((role) => clipText(role, 128)),
					serversFrom: profile ? "profile mcpServers" : "harness document agents.general",
					deferFrom: profile ? (profile.mcpDefer ? "profile mcpDefer" : "none") : "harness document general.mcpDefer",
				},
		readOnly: profile?.readOnly === true,
		enabled: agentEnabled(id, document),
	};
}

/**
 * Every agent's effective definition, resolved from what launches use today (profiles, tool floors, skill eligibility):
 * `main`, `general`, then each loaded profile by name. Reads files only; a child launch never calls this.
 */
export function resolveAgents(ctx: ConfigContext): ResolvedAgentSpec[] {
	const document = effectiveHarness(ctx);
	return withHarness(document, () => resolveIn(ctx, document));
}

function resolveIn(ctx: ConfigContext, document: HarnessDocument): ResolvedAgentSpec[] {
	const skills = loadedSkills(ctx);
	const profiles = loadProfiles(
		ctx.cwd,
		ctx.home ?? os.homedir(),
		ctx.projectTrusted,
		process.env,
		undefined,
		undefined,
		{
			includeDisabled: true,
		},
	);
	// The session owns coordinator identity: a profile called `main` or `general` is not listed as another agent.
	const children = [...profiles.values()]
		.filter((profile) => profile.name.length > 0 && profile.name !== MAIN_AGENT && profile.name !== GENERAL_PROFILE)
		.sort((a, b) => a.name.localeCompare(b.name))
		.slice(0, 126);
	const main: ResolvedAgentSpec = {
		id: MAIN_AGENT,
		description: MAIN_DESCRIPTION,
		source: BUILT_IN,
		execution: "coordinator",
		model: {},
		tools: (ctx.live?.toolNames?.() ?? [])
			.filter((name) => name.length > 0)
			.map((name) => ({ name: clipText(name, 256), provenance: ["session"] }))
			.sort(byName)
			.slice(0, 256),
		skills: {
			listed: cleanNames(
				skills.map((skill) => skill.name),
				256,
			),
			preload: [],
			excludedCoordinatorOnly: [],
			listedFrom: "session",
			preloadFrom: "none",
		},
		mcp: { servers: [], deferRoles: [], serversFrom: "session", deferFrom: "none" },
		readOnly: false,
		enabled: true,
	};
	return [
		main,
		childSpec(undefined, skills, document),
		...children.map((profile) => childSpec(profile, skills, document)),
	];
}

function byName(a: { name: string }, b: { name: string }): number {
	return a.name.localeCompare(b.name);
}
