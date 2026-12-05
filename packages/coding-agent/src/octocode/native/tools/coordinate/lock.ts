/** The `coordinate` `lock` action: reserve paths, tell the parent when they go beyond the brief, and say what is held. */

import { storedText } from "@octocodeai/octocode-common/sanitize";
import type { FeatureContext } from "../../../../core/features/index.ts";
import { textResult } from "../../../shared/util.ts";
import { plural } from "../../../shared/text.ts";
import { lockAdvice } from "../../../team/lock-advice.ts";
import { describeConflicts, memberGoals } from "../../../team/routing.ts";
import type { Team } from "../../../team/session.ts";
import { teamWorkspace } from "../../../team/store/workspace.ts";
import { tellParentBeyondBrief } from "../../../team/tools/beyond-brief.ts";
import { type CoordinateParams, reshapedLeases } from "./text.ts";

export async function lockAction(
	team: Team,
	ctx: FeatureContext,
	params: CoordinateParams,
	signal: AbortSignal | undefined,
	now: number,
): Promise<ReturnType<typeof textResult>> {
	if (!params.paths?.length) throw new Error("lock needs paths.");
	const paths = params.paths;
	const reason = storedText(params.reason, 200) || "editing";
	const result = await team.patiently(() => team.lock(paths, reason), signal);
	if (!result.ok) throw new Error(describeConflicts(result.conflicts, now, memberGoals(team.members())));
	const toldNote = await tellParentBeyondBrief(team, paths, reason);
	const total = result.held > result.leases.length ? ` You hold ${result.held}.` : "";
	const mine = team.snapshot().members.find((member) => member.id === team.id)?.locks ?? [];
	const advice = lockAdvice(teamWorkspace(ctx.cwd), mine);
	const reserved = `Reserved ${plural(result.leases.length, "path")}`;
	return textResult(`${reserved}${reshapedLeases(paths, result.leases)}.${total}${toldNote}${advice}`, {
		summary: reserved,
	});
}
