import type { FeatureContext, SessionStartEvent } from "../../core/features/index.ts";
import { notify } from "../shared/commands.ts";
import { scratchRoot, sweepScratch } from "./handoff/scratch.ts";
import { stoppedChildrenNotice } from "./handoff/stopped-notice.ts";
import { pruneNotice } from "./prune-notice.ts";

/**
 * Schedules `session_start` housekeeping off the initial greet/render critical path and cancels pending timers on shutdown.
 */
export function createStartupHousekeeping(): {
	start: (event: SessionStartEvent, ctx: FeatureContext, isActive: () => boolean) => void;
	stop: () => void;
} {
	let sweepTimer: ReturnType<typeof setTimeout> | undefined;
	let pruneTimer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		if (sweepTimer) clearTimeout(sweepTimer);
		if (pruneTimer) clearTimeout(pruneTimer);
		sweepTimer = undefined;
		pruneTimer = undefined;
	};
	return {
		stop,
		start(event, ctx, isActive) {
			stop();
			const root = scratchRoot(ctx.cwd);
			sweepTimer = setTimeout(() => {
				sweepTimer = undefined;
				void sweepScratch(root);
			}, 2_500);
			sweepTimer.unref();
			void stoppedChildrenNotice(event, ctx.sessionManager.getSessionId())
				.then((note) => {
					if (note && isActive() && ctx.hasUI) notify(ctx.ui, note.text, note.level);
				})
				.catch(() => undefined);
			if (ctx.hasUI) {
				pruneTimer = setTimeout(() => {
					pruneTimer = undefined;
					if (!isActive()) return;
					void pruneNotice(ctx)
						.then((note) => {
							if (note && isActive() && ctx.hasUI) notify(ctx.ui, note.text, note.level);
						})
						.catch(() => undefined);
				}, 300);
				pruneTimer.unref();
			}
		},
	};
}
