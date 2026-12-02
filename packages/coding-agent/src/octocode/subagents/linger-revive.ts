import type { FeatureContext } from "../../core/features/index.ts";
import { modelLookup } from "../shared/util.ts";
import type { AgentRuns, Run } from "./claim.ts";
import { Isolation } from "./isolation.ts";
import type { Lingering } from "./linger.ts";
import { runSubagent } from "./process.ts";
import { buildRouteArgs, type ChildSession, childSession } from "./process/session.ts";
import { startGate } from "./rate-gate.ts";
import type { RelayHost } from "./relay.ts";
import { startBackground } from "./run-execution.ts";
import { createChildFinish } from "./run-finish.ts";
import type { RunDetails } from "./run-types.ts";
import { runDetails, tracker } from "./tracking.ts";

export function createLingeringReviver(options: {
	readonly runs: AgentRuns;
	readonly record: <T>(run: Run, details: RunDetails, session: ChildSession, work: Promise<T>) => Promise<T>;
	readonly relayHost: (ctx: Pick<FeatureContext, "hasUI" | "ui">) => RelayHost;
	readonly getLingering: () => Lingering;
}) {
	const { runs, record, relayHost, getLingering } = options;
	return (run: Run, ctx: FeatureContext, { text, message }: { text: string; message: string }) => {
		const session = childSession(run.identity);
		const details = runDetails(run, session);
		const generation = runs.session;
		runs.live.set(run.identity.id, details);
		const tracking = tracker(run.identity, details, modelLookup(ctx), ctx);
		const args = buildRouteArgs(run.profile, run.route, session, run.identity.mcpNamed);
		const host = relayHost(ctx);
		const onProgress = tracking(undefined);
		const launch = (signal: AbortSignal) =>
			record(
				run,
				details,
				session,
				tracking.withScreenshots(
					startGate.wait(run.route, signal).then(() =>
						runSubagent({
							task: message,
							args,
							cwd: ctx.cwd,
							profile: run.profile,
							identity: run.identity,
							model: run.model,
							modelRegistry: ctx.modelRegistry,
							host,
							signal,
							onProgress,
						}),
					),
				),
			);
		const finish = createChildFinish({
			ctx,
			runs,
			run,
			isolation: new Isolation(run.identity.id, run.identity.item),
			current: () => generation === runs.session,
			isBackground: () => true,
		});
		startBackground(
			runs,
			run,
			details,
			text,
			launch,
			finish,
			ctx.sessionManager.getSessionId(),
			getLingering().window(run, ctx),
		);
	};
}
