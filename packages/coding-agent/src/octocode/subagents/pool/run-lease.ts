import { decide, type ActionClass, type PermissionMode } from "../../permission/mode.ts";
import { childHookMode, type HookMode } from "../../shared/hook-mode.ts";
import type { Identity } from "../process/env.ts";
import type { AgentProfile } from "../profiles.ts";

/** What a pooled run is allowed, fixed when it starts; mirrors `RunCapabilityLease` in `crates/octocode-core-contracts/src/rpc.rs`. */
export interface RunCapabilityLease {
	readonly runId: string;
	readonly agentId: string;
	readonly cwd: string;
	readonly readOnly: boolean;
	readonly lean: boolean;
	readonly hooks: HookMode;
	readonly permissionMode: PermissionMode;
	readonly permissionGrants: readonly ActionClass[];
	readonly localResearchPreauthorized: boolean;
	readonly allowedScratchRoots: readonly string[];
	readonly allowedWriteRoots: readonly string[];
}

/** The lease of one run: its working directory, profile limits, hook mode, permission mode and the roots it may write. */
export function buildRunCapabilityLease(options: {
	readonly cwd: string;
	readonly identity: Identity;
	readonly profile?: AgentProfile;
}): RunCapabilityLease {
	const { cwd, identity, profile } = options;
	const hooks = identity.hooks ?? childHookMode(profile?.hooks);
	const permissionMode = identity.permission?.mode ?? "full";
	const permissionGrants = identity.permission?.grants ?? [];
	const mcpReadAllowed = decide(permissionMode, "mcp.read") === "allow" || permissionGrants.includes("mcp.read");
	const allowedWriteRoots = identity.isolation
		? [identity.isolation.cwd, ...(identity.scratch ? [identity.scratch] : [])]
		: [];
	return {
		runId: identity.runId ?? identity.id,
		agentId: identity.id,
		cwd: identity.isolation?.cwd ?? cwd,
		readOnly: Boolean(profile?.readOnly),
		lean: Boolean(profile?.lean),
		hooks,
		permissionMode,
		permissionGrants,
		localResearchPreauthorized: hooks === "off" && mcpReadAllowed,
		allowedScratchRoots: identity.scratch ? [identity.scratch] : [],
		allowedWriteRoots,
	};
}
