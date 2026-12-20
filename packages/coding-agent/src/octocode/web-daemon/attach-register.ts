import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { serialQueue } from "@octocodeai/octocode-common/serial-queue";
import type { FeatureSetup, FeatureContext } from "../../core/features/index.ts";
import { openBacklog } from "../backlog/context.ts";
import { say } from "../shared/commands.ts";
import { plural } from "../shared/text.ts";
import type { WorkspaceRuntime } from "../workspace/runtime.ts";
import { startAttachServer, type AttachEndpoint, type SessionAttach } from "./attach-server.ts";
import { daemonOpener } from "./open.ts";
import { reloadAttachedSession } from "./session-reload.ts";
import { sessionToolStates } from "./session-tools.ts";
import type { NativeToolsLive } from "./tool-exposure.ts";

export type { SessionAttach } from "./attach-server.ts";

const WEB_SETTINGS_CHANNEL = "web:open-settings:request";

/**
 * Every non-subagent session starts an owner-only attach endpoint at `session_start`, so the user-level web daemon can
 * list and reach it, and stops it (removing its record) at `session_shutdown`. `nativeTools` lets the session's page
 * show what the session declares of each tool; `boardChanged` repaints the session's board counts after the daemon
 * changed the board.
 */
export function registerSessionAttach(
	api: FeatureSetup,
	options: {
		isSubagent: boolean;
		workspace?: WorkspaceRuntime;
		env?: NodeJS.ProcessEnv;
		nativeTools?: () => NativeToolsLive;
		boardChanged?: (ctx: FeatureContext) => void;
		configChanged?: (ctx: FeatureContext) => Promise<void> | void;
	},
): SessionAttach {
	const env = options.env ?? process.env;
	let endpoint: AttachEndpoint | undefined;
	const enqueue = serialQueue();
	const stop = () =>
		enqueue(async () => {
			const previous = endpoint;
			endpoint = undefined;
			await previous?.close();
		});
	const start = (ctx: FeatureContext) =>
		enqueue(async () => {
			const { workspace, nativeTools, boardChanged, configChanged } = options;
			if (options.isSubagent || !workspace) return undefined;
			const sessionId = ctx.sessionManager.getSessionId();
			if (endpoint?.sessionId === sessionId) return endpoint;
			const previous = endpoint;
			endpoint = undefined;
			await previous?.close();
			const backlog = openBacklog(ctx, { isSubagent: false, env });
			endpoint = await startAttachServer(
				{
					sessionId,
					cwd: ctx.cwd,
					repo: { key: backlog.store.repo, name: backlog.repoName, root: backlog.repoRoot },
					workspace: workspace.bind(ctx, backlog),
					...(nativeTools ? { tools: () => sessionToolStates(nativeTools()) } : {}),
					...(boardChanged ? { boardChanged: () => boardChanged(ctx) } : {}),
					configChanged: configChanged ? () => configChanged(ctx) : () => reloadAttachedSession(api, ctx, sessionId),
				},
				env,
			);
			return endpoint;
		});
	const attach: SessionAttach = { ensure: start };
	if (!options.isSubagent && options.workspace) {
		const openSettings = daemonOpener(attach, {
			env,
			window: () => api.settings.get().web?.window ?? "app",
		});
		api.channels.on(WEB_SETTINGS_CHANNEL, (reply) => {
			if (typeof reply !== "function") return;
			reply(async (ctx: FeatureContext, section?: string) => {
				try {
					const result = await openSettings(ctx, "settings", undefined, section);
					const idle = result.idleMinutes ? plural(result.idleMinutes, "minute") : "its idle time";
					const lead = result.opened ? "Opened the web workspace." : "The web workspace is ready at the link above.";
					say(ctx, `${lead} It stops after ${idle} idle (/web stop ends it now).`);
				} catch (error) {
					say(ctx, `Could not open Local Web settings: ${errorMessage(error)}`, "warning");
				}
			});
		});
		// A session that cannot attach (an unreadable database, no free port) still works; `/web` tries again and says why.
		api.bus.on("session_start", (_event, ctx) => void start(ctx).catch(() => undefined));
		api.bus.on("session_shutdown", () => stop());
	}
	return attach;
}
