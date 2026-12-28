import path from "node:path";
import type { FeatureSetup } from "../../../core/features/index.ts";
import { onConfigChange } from "../../events/config-change.ts";
import { backgroundObserver } from "./background-observer.ts";
import type { EventPolicy } from "./event-policy.ts";
import type { Dispatch, ReportFailure } from "./types.ts";

/** ConfigChange hooks run in the background: a slow one holds nothing up. */
export const configChangePolicy: EventPolicy = { quietSlow: true };

/**
 * ConfigChange observers: one run per settings file this session saved, matched on the source (`user_settings` or
 * `project_settings`), with the source and the file path and never a value. The write already succeeded, and the hook's
 * output is not read. A change made while a ConfigChange hook runs (a hook that saves a setting) fires no further hook,
 * so a hook cannot loop through its own writes.
 */
export function registerConfigChangeHook(
	api: FeatureSetup,
	runner: { dispatch: Dispatch; reportFailure: ReportFailure },
): void {
	const observer = backgroundObserver(api, runner);
	let running = false;
	let unsubscribe: (() => void) | undefined;
	const stop = () => {
		unsubscribe?.();
		unsubscribe = undefined;
	};
	api.bus.on("session_shutdown", async () => stop());
	api.bus.on("session_start", async () => {
		stop();
		unsubscribe = onConfigChange(({ source, file }) => {
			const ctx = observer.context();
			if (!ctx || running) return;
			// Another session of this process may hold another folder's project settings.
			if (source === "project_settings" && !path.resolve(file).startsWith(path.resolve(ctx.cwd) + path.sep)) return;
			const task = observer.start(ctx, "ConfigChange", [source], () => ({ source, file_path: file }));
			if (!task) return;
			running = true;
			void task.finally(() => {
				running = false;
			});
		});
	});
}
