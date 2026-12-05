import type { FeatureContext, FeatureSetup } from "../../../core/features/index.ts";
import type { EventPolicy } from "./event-policy.ts";
import type { Dispatch, HooksView, ReportFailure } from "./types.ts";

/** PathChanged hooks observe in the background, as Notification hooks do: a slow one holds nothing up. */
export const pathChangedPolicy: EventPolicy = { quietSlow: true };

/**
 * PathChanged observers: one run per changed path the change notices told (`team/change-notice/`), matched on the path.
 * They cannot block and outlive no session: shutdown aborts the running ones. A failure is reported, never thrown.
 */
export function pathChangedHook(
	api: FeatureSetup,
	{ dispatch, reportFailure }: { dispatch: Dispatch; reportFailure: ReportFailure },
): HooksView["pathChanged"] {
	let controller = new AbortController();
	api.bus.on("session_start", async () => {
		controller.abort();
		controller = new AbortController();
	});
	api.bus.on("session_shutdown", async () => controller.abort());
	return async (payload, ctx: FeatureContext) => {
		const signal = controller.signal;
		if (signal.aborted) return;
		await dispatch(ctx, "PathChanged", [payload.path], () => ({ ...payload }), signal).then(
			() => undefined,
			(error: unknown) => {
				if (!signal.aborted) reportFailure(ctx, "PathChanged", error);
			},
		);
	};
}
