import type { ConfigCatalog } from "../configuration/index.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { openPreSession, type PreSessionHandle, type PreSessionScreen } from "../modes/rust-tui/pre-session.ts";
import { hostChannelFd } from "../modes/rust-tui/host-channel.ts";
import { isInputDisabled } from "./no-input.ts";

/**
 * The screen the questions before a session are drawn on: the Rust terminal client that started this process
 * (`modes/rust-tui/pre-session.ts`), in its pre-session state. One client serves every question of a start (trust, a
 * worktree, the session picker, first-time setup), so the screen does not flicker between them, and the session binds
 * on the same client afterwards. Without that client (print, RPC, `--no-input`, piped input) there is no screen and the
 * caller asks as plain lines (`plain-prompt.ts`).
 *
 * `closeStartupScreen` ends the questions before the session starts; the client keeps the terminal. A questions screen
 * left idle ends by itself after `IDLE_CLOSE_MS`.
 */

/** How long the questions screen waits for the next question before it ends. */
const IDLE_CLOSE_MS = 1500;

/** Whether this process was started by the terminal client, so its questions can be drawn. */
export function startupScreenAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
	return hostChannelFd(env) !== undefined && !isInputDisabled(env);
}

let shared: Promise<PreSessionHandle | undefined> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;

/**
 * Asks `fn`'s questions on the client's screen, starting the client for the first. Resolves with what `fn` returns, or
 * `undefined` when there is no screen (or the client could not start): nothing was asked, and the caller asks plainly.
 */
export async function onStartupScreen<T>(
	settings: SettingsManager,
	cwd: string,
	fn: (screen: PreSessionScreen) => Promise<T>,
): Promise<{ value: T } | undefined> {
	if (!startupScreenAvailable()) return undefined;
	clearTimeout(idle);
	let handle = await (shared ??= openPreSession({ settings, cwd }));
	if (handle?.closed) {
		// The questions were ended: the next one opens them again on the same client.
		shared = openPreSession({ settings, cwd });
		handle = await shared;
	}
	if (!handle) return undefined;
	try {
		return { value: await fn(handle.screen) };
	} finally {
		idle = setTimeout(() => void closeStartupScreen(), IDLE_CLOSE_MS);
		idle.unref();
	}
}

/** Ends the questions, if any are open. The client stays: the session binds on it. */
export async function closeStartupScreen(): Promise<void> {
	clearTimeout(idle);
	const open = shared;
	shared = undefined;
	await (await open)?.close();
}

/**
 * Shows the settings list (`octocode configuration`) on the client's screen and resolves when the person closes it.
 * `false` when there is no screen (the caller lists the settings as lines).
 */
export async function configureOnStartupScreen(
	settings: SettingsManager,
	cwd: string,
	catalog: ConfigCatalog,
	defaultScope?: "global" | "project",
): Promise<boolean> {
	if (!startupScreenAvailable()) return false;
	const handle = await openPreSession({
		settings,
		cwd,
		configuration: { catalog, ...(defaultScope ? { defaultScope } : {}) },
	});
	if (!handle) return false;
	try {
		await handle.screen.configure();
	} finally {
		await handle.close();
	}
	return true;
}
