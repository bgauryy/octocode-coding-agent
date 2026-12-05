import type { FeatureContext } from "../../../../core/features/index.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";

/** Callbacks other domains wire into the coordinate tool (`index.ts`). */
export type DescribeWorktrees = (
	cwd: string,
	deps: { members: () => Member[]; self?: string | undefined },
) => Promise<string | undefined>;
export type StopAgent = (id: string, by: string) => string | undefined;
export type MergeAgent = (
	id: string,
	ctx: FeatureContext,
	signal?: AbortSignal,
	discard?: boolean,
) => Promise<{ ok: boolean; text: string }>;
export type MergeBranch = (
	branch: string,
	ctx: FeatureContext,
	signal?: AbortSignal,
) => Promise<{ ok: boolean; text: string }>;
