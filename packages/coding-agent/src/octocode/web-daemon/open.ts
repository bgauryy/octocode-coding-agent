import type { FeatureContext } from "../../core/features/index.ts";
import { createAppWindow, type WebWindowMode } from "../browser/app-window.ts";
import { setItemDaemonOrigin } from "../shared/item-ref.ts";
import { say } from "../shared/commands.ts";
import type { DaemonOpened, WebView } from "../workspace/command.ts";
import type { SessionAttach } from "./attach-server.ts";
import { openOnHost, planOpen } from "../browser/host-opener.ts";
import { registerSecretValue } from "@octocodeai/octocode-common/sanitize";
import { CODE_LIFETIME_MS, LAUNCH_CODE_ROUTE, LAUNCH_DOOR_PREFIX } from "./launch-code.ts";
import { daemonRequest, ensureWebDaemon, waitForSession, type LaunchedDaemon, type LaunchOptions } from "./launcher.ts";

/**
 * The running daemon with this session attached to it, for a command that needs both (`/web`, `/remote`): starts
 * or reuses the daemon and waits until it lists this session. Throws when the daemon cannot start or be reached, or
 * this session cannot attach.
 */
export async function attachedDaemon(
	attach: SessionAttach,
	ctx: FeatureContext,
	options: LaunchOptions & { sessionWaitMs?: number } = {},
): Promise<LaunchedDaemon & { sessionId: string }> {
	const endpoint = await attach.ensure(ctx);
	if (!endpoint) throw new Error("This session cannot accept the web daemon.");
	const daemon = await ensureWebDaemon(options);
	if (!(await waitForSession(daemon, endpoint.sessionId, options.sessionWaitMs)))
		throw new Error("This session did not attach to the web daemon in time.");
	// Item ids drawn from now on link to this daemon.
	setItemDaemonOrigin(daemon.origin);
	return { ...daemon, sessionId: endpoint.sessionId };
}

/** A one-time code for the page (`launch-code.ts`); throws when the daemon does not issue one. */
async function launchCode(daemon: LaunchedDaemon): Promise<string> {
	const answer = await daemonRequest(daemon, LAUNCH_CODE_ROUTE, { method: "POST" });
	const code = answer?.status === 200 ? (answer.json() as { code?: unknown }).code : undefined;
	if (typeof code !== "string") throw new Error("The web daemon did not issue a launch code.");
	return code;
}

/**
 * `/web`: makes sure this session accepts the daemon, starts or reuses the daemon, and opens the page on this session.
 * The URL carries a one-time code and the requested view, never the launch token, since it goes through a process
 * argument. Where no browser
 * opens, the notice gives the address: its code is registered as a secret first, so the terminal shows it while
 * every redacted copy (the session's pages and the devices following it, the session file, the model) reads `[redacted]`.
 * Throws when the daemon cannot start or be reached or this session cannot attach, so the caller falls back to the
 * per-session server.
 */
export function daemonOpener(
	attach: SessionAttach,
	options: LaunchOptions & {
		open?: (url: string) => Promise<string | void>;
		/** The `web.window` setting, read when the page opens. */
		window?: () => WebWindowMode;
		sessionWaitMs?: number;
	} = {},
): (ctx: FeatureContext, view: WebView, item?: string, section?: string) => Promise<DaemonOpened> {
	// The daemon outlives this session, so its window is never closed with it: it ends with the browser, and a profile
	// left by an earlier crash is removed at the next launch.
	const appWindow = createAppWindow(options.window ? { mode: options.window } : {});
	return async (ctx, view, item, section) => {
		// A page opened before the daemon can reach this session would show an error: use the per-session server instead.
		const daemon = await attachedDaemon(attach, ctx, options);
		const code = await launchCode(daemon);
		const url = new URL(`${daemon.origin}${LAUNCH_DOOR_PREFIX}${code}`);
		url.searchParams.set("s", daemon.sessionId);
		url.searchParams.set("view", view);
		if (item) url.searchParams.set("item", item);
		if (section) url.searchParams.set("section", section);
		const open = options.open ?? appWindow.open;
		// Every `/web` open checks host-opener so SSH or headless sessions print the clickable address cleanly.
		const notice = await openOnHost(url.href, open, planOpen(options.env));
		// A notice that carries the address means nothing opened: the person copies it from here. Registered before it is
		// said, the code shows in this terminal only.
		const printed = Boolean(notice?.includes(url.href));
		if (printed) registerSecretValue(code);
		if (notice)
			say(
				ctx,
				printed ? `${notice}\nThe link works once, within ${CODE_LIFETIME_MS / 60_000} minutes.` : notice,
				"warning",
			);
		return {
			opened: !printed,
			pid: daemon.record.pid,
			...(daemon.idleMinutes ? { idleMinutes: daemon.idleMinutes } : {}),
		};
	};
}
