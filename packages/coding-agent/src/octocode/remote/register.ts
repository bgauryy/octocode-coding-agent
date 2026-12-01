import type { FeatureSetup, CommandContext, FeatureContext } from "../../core/features/index.ts";
import type { Subcommands } from "../shared/commands.ts";
import { registerSessionAttach } from "../web-daemon/attach-register.ts";
import { setItemDaemonOrigin, setItemLinkHandler, setItemWorkspace } from "../shared/item-ref.ts";
import { readWorkspaceIdentity } from "../../storage/workspace.ts";
import { attachedDaemon, daemonOpener } from "../web-daemon/open.ts";
import { findWebDaemon, stopWebDaemon } from "../web-daemon/launcher.ts";
import type { NativeToolsLive } from "../web-daemon/tool-exposure.ts";
import { getWarningRegistry } from "../../core/application/index.ts";
import { type WorkspaceView, warningsCommand, webCommand } from "../workspace/command.ts";
import type { WorkspaceRuntime } from "../workspace/runtime.ts";
import { registerRemoteAutoStart, remoteCommand, type RemoteHost } from "./command.ts";

/**
 * The commands that reach this session through the user-level web daemon: `/web` opens the daemon's page (this
 * session's own server when the daemon cannot start), `/web stop` stops the daemon, and `/remote` publishes it for another device, with
 * `remote.autoStart` at session start. One attach endpoint serves both; it also answers the page's Tools panel with
 * `nativeTools` and repaints the board counts with `boardChanged` after an edit on the page. Never registered for a
 * subagent.
 */
export function registerWebCommands(
	api: FeatureSetup,
	options: {
		commands: Subcommands;
		workspace: WorkspaceRuntime | undefined;
		openWorkspace: (ctx: FeatureContext, view: WorkspaceView, item?: string) => Promise<string>;
		nativeTools?: () => NativeToolsLive;
		boardChanged?: (ctx: FeatureContext) => void;
	},
): void {
	const attach = registerSessionAttach(api, {
		isSubagent: options.workspace === undefined,
		workspace: options.workspace,
		...(options.nativeTools ? { nativeTools: options.nativeTools } : {}),
		...(options.boardChanged ? { boardChanged: options.boardChanged } : {}),
	});
	const openDaemon = daemonOpener(attach, { window: () => api.settings.get().web?.window ?? "app" });
	const web = webCommand(
		options.openWorkspace,
		openDaemon,
		async () => {
			setItemDaemonOrigin(undefined);
			return stopWebDaemon();
		},
	);
	options.commands.add("web", web);
	options.commands.add("warnings", warningsCommand(openDaemon, () => getWarningRegistry().list()));
	// A click on a drawn backlog id in fullscreen mode runs `/web item <id>` on this session.
	let context: FeatureContext | undefined;
	api.bus.on("session_start", (_event, ctx) => {
		context = ctx;
		// Drawn item ids name this session's workspace, so a click opens that workspace's board.
		try {
			setItemWorkspace(readWorkspaceIdentity(ctx.cwd)?.id);
		} catch {
			setItemWorkspace(undefined);
		}
		// A daemon already running (another session started it) is where drawn item ids link to.
		void findWebDaemon().then(
			(daemon) => setItemDaemonOrigin(daemon?.origin),
			() => undefined,
		);
	});
	setItemLinkHandler((ref) => {
		// A command context adds session controls `/web` never calls.
		if (context) void web.handler(`item ${ref}`, context as CommandContext);
	});
	const host: RemoteHost = {
		daemon: (ctx) => attachedDaemon(attach, ctx),
		settings: () => api.settings.get().remote ?? {},
	};
	registerRemoteAutoStart(api, host);
	options.commands.add("remote", remoteCommand(host));
}
