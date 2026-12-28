import type { FeatureContext, FeatureSetup } from "../../../core/features/index.ts";
import type { HookEvent } from "../catalog.ts";
import type { HookHandler } from "../contracts.ts";
import type { Dispatch, ReportFailure } from "./types.ts";

export interface BackgroundObserver {
	/**
	 * Runs the hooks of `event` matching `names` without waiting for them; false when nothing ran (the session is closed).
	 * A failure other than the shutdown abort is reported, never thrown. The promise settles when the hooks ended.
	 */
	start(
		ctx: FeatureContext,
		event: HookEvent,
		names: string[],
		input: () => Record<string, unknown>,
		hookFilter?: (hook: HookHandler) => boolean,
	): Promise<void> | undefined;
	/** The context of the session that started last; undefined after it shut down. */
	context(): FeatureContext | undefined;
}

/**
 * The observe-only dispatch Notification, PermissionDenied and ConfigChange share: hooks outlive the foreground turn but
 * never their session. A session start or shutdown aborts the running ones and waits for them.
 */
export function backgroundObserver(
	api: FeatureSetup,
	{ dispatch, reportFailure }: { dispatch: Dispatch; reportFailure: ReportFailure },
): BackgroundObserver {
	let controller = new AbortController();
	let closed = false;
	let context: FeatureContext | undefined;
	const active = new Set<Promise<void>>();
	const stop = async () => {
		closed = true;
		controller.abort();
		await Promise.allSettled(active);
	};
	api.bus.on("session_shutdown", async () => {
		context = undefined;
		await stop();
	});
	api.bus.on("session_start", async (_event, ctx) => {
		await stop();
		controller = new AbortController();
		closed = false;
		context = ctx;
	});
	return {
		start(ctx, event, names, input, hookFilter) {
			if (closed) return undefined;
			const signal = controller.signal;
			const task: Promise<void> = dispatch(ctx, event, names, input, signal, undefined, hookFilter)
				.then(
					() => undefined,
					(error: unknown) => {
						if (!signal.aborted) reportFailure(ctx, event, error);
					},
				)
				.finally(() => active.delete(task));
			active.add(task);
			return task;
		},
		context: () => context,
	};
}
