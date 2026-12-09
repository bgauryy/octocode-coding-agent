import type { SettingsManager } from "../core/settings-manager.ts";
import { resolveRustTuiBinary } from "../modes/rust-tui/binary.ts";
import { openPreSession, type PreSessionHandle, type PreSessionScreen } from "../modes/rust-tui/pre-session.ts";
import { isInputDisabled } from "./no-input.ts";

/**
 * The screen the questions before a session are drawn on: the Rust terminal client in its pre-session mode
 * (`modes/rust-tui/pre-session.ts`). One client serves every question of a start (trust, a worktree, the session
 * picker, first-time setup), so the screen does not flicker between them. Without a terminal on stdin and stdout,
 * without the client (not built, Windows), or under `--no-input`, there is no screen and the caller
 * asks as plain lines (`plain-prompt.ts`).
 *
 * The client holds the terminal until it is closed: `closeStartupScreen` before anything prints for the person (a
 * refusal, a notice) and before the session starts. A client left idle closes by itself after `IDLE_CLOSE_MS`.
 */

/** How long the client waits for the next question before it closes. */
const IDLE_CLOSE_MS = 1500;

/** The client binary when the questions can be drawn; undefined when they must be asked plainly. */
export function startupScreenBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
	if (process.platform === "win32" || isInputDisabled(env)) return undefined;
	return resolveRustTuiBinary(env);
}

let shared: Promise<PreSessionHandle | undefined> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let current: PreSessionHandle | undefined;

/** A process that ends takes the client with it, whatever the exit path. */
function killOnExit(handle: PreSessionHandle): void {
	if (current === undefined) process.once("exit", () => current?.kill());
	current = handle;
}

/**
 * Asks `fn`'s questions on the client's screen, starting the client for the first. Resolves with what `fn` returns, or
 * `undefined` when there is no screen (or the client could not start): nothing was asked, and the caller asks plainly.
 */
export async function onStartupScreen<T>(
	settings: SettingsManager,
	cwd: string,
	fn: (screen: PreSessionScreen) => Promise<T>,
): Promise<{ value: T } | undefined> {
	const binary = startupScreenBinary();
	if (!binary) return undefined;
	clearTimeout(idle);
	let handle = await (shared ??= openPreSession(binary, { settings, cwd }));
	if (handle?.closed) {
		// The client ended (the user closed it): the next question gets a new one.
		shared = openPreSession(binary, { settings, cwd });
		handle = await shared;
	}
	if (!handle) return undefined;
	killOnExit(handle);
	try {
		return { value: await fn(handle.screen) };
	} finally {
		idle = setTimeout(() => void closeStartupScreen(), IDLE_CLOSE_MS);
		idle.unref();
	}
}

/** Ends the client, if one is open, and waits for it to restore the terminal. */
export async function closeStartupScreen(): Promise<void> {
	clearTimeout(idle);
	const open = shared;
	shared = undefined;
	const handle = await open;
	if (handle && handle === current) current = undefined;
	await handle?.close();
}
