import type { FeatureSetup, FeatureContext } from "../../core/features/index.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { serialQueue } from "@octocodeai/octocode-common/serial-queue";
import { registerSecretValue } from "@octocodeai/octocode-common/sanitize";
import { say } from "../shared/commands.ts";
import { createAppWindow } from "./app-window.ts";
import { openOnHost, planOpen } from "./host-opener.ts";
import { CODE_LIFETIME_MS, LAUNCH_DOOR_PREFIX, requestLaunchDoor } from "./launch-code.ts";

interface WebServer {
	url: string;
	close(): Promise<void>;
	validate?: () => Promise<boolean>;
}

/**
 * Opens the per-session web server's page. The default opener is an isolated app window (`web.window`), which closes
 * with the server: its page is useless once the server stops. An injected `open` replaces it. A notice from the
 * opener (the page fell back to the default browser) is shown to the session. The opener gets the server's one-time door
 * (`launch-code.ts`), never its token: the address sits in the browser's process arguments for the window's life.
 */
export function webLauncher(api: FeatureSetup, open?: (url: string) => Promise<string | void>) {
	let context: FeatureContext | undefined;
	// A warning written to stderr would paint inside the terminal's prompt row: say it as a session notice.
	const appWindow = createAppWindow({
		mode: () => api.settings.get().web?.window ?? "app",
		onError: (message) => (context ? context.ui.notify(message, "warning") : void process.stderr.write(`${message}\n`)),
	});
	const opener = open ?? appWindow.open;
	api.bus.on("session_start", (_event, ctx) => {
		context = ctx;
	});
	let server: WebServer | undefined;
	let key = "";
	const enqueue = serialQueue();
	const close = () =>
		enqueue(async () => {
			const previous = server;
			server = undefined;
			await previous?.close();
			await appWindow.close();
		});
	api.bus.on("session_start", close);
	api.bus.on("session_shutdown", close);
	return (sessionKey: string, start: () => Promise<WebServer>, view: "board" | "activity", item?: string) =>
		enqueue(async () => {
			if (server && !((await server.validate?.().catch(() => false)) ?? true)) {
				const previous = server;
				server = undefined;
				await previous.close();
			}
			if (!server || key !== sessionKey) {
				const previous = server;
				server = undefined;
				await previous?.close();
				server = await start();
				key = sessionKey;
			}
			const url = await requestLaunchDoor(server.url);
			url.searchParams.set("view", view);
			if (item) url.searchParams.set("item", item);
			// An address said in the terminal is a live code: registered first, every redacted copy reads `[redacted]`.
			const printed = () => registerSecretValue(url.pathname.slice(LAUNCH_DOOR_PREFIX.length));
			let notice: string | undefined;
			try {
				// An item opened by click or `/web item` may come from an SSH or headless session: give the address there.
				notice = (item ? await openOnHost(url.href, opener, planOpen()) : await opener(url.href)) || undefined;
			} catch (error) {
				// The server is running: give the address, so a headless or SSH session can still reach it.
				printed();
				throw new Error(`no browser could be started (${errorMessage(error)}); open ${url.href}`, { cause: error });
			}
			const unopened = Boolean(notice?.includes(url.href));
			if (unopened) {
				printed();
				notice = `${notice}\nThe link works once, within ${CODE_LIFETIME_MS / 60_000} minutes.`;
			}
			if (notice && context) say(context, notice, "warning");
			// The caller says this address: the door while nobody has used it, else the page's, which carries no capability.
			return unopened ? url.href : `${url.origin}/`;
		});
}
