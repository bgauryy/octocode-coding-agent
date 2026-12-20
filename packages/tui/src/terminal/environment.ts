const PASTE_IDLE_TIMEOUT_MS = 500;

const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const DEFAULT_SSH_ESCAPE_TIMEOUT_MS = 100;
/** Over SSH a paste can stall longer between chunks, so its end marker is awaited longer. */
const DEFAULT_SSH_PASTE_TIMEOUT_MS = 3000;

export function isAppleTerminalSession(): boolean {
	return process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal";
}

/**
 * Refresh terminal dimensions on POSIX platforms by sending SIGWINCH to this process.
 * Best-effort: some environments (restricted seccomp or LSM policies) return EACCES
 * for `kill(2)`; in that case the dimensions refresh is skipped rather than crashing.
 */
export function refreshTerminalDimensions(): void {
	if (process.platform === "win32" || process.pid <= 0) return;
	try {
		process.kill(process.pid, "SIGWINCH");
	} catch {
		// Signal delivery not permitted in this environment; ignore.
	}
}

/** A positive number in the environment variable, else the SSH default over SSH, else the local default. */
function resolveTimeoutMs(
	env: NodeJS.ProcessEnv,
	variable: string,
	localDefaultMs: number,
	sshDefaultMs: number,
): number {
	const configured = Number(env[variable]);
	if (Number.isFinite(configured) && configured > 0) return configured;
	return env.SSH_CONNECTION || env.SSH_TTY ? sshDefaultMs : localDefaultMs;
}

/**
 * Resolve how long to wait for the rest of an escape sequence before
 * dispatching a lone ESC as the Escape key. Legacy Alt+key input is ESC plus
 * another byte, so high-latency transports need a longer reassembly window.
 */
export function resolveEscapeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return resolveTimeoutMs(env, "OCTOCODE_TUI_ESC_TIMEOUT", DEFAULT_ESCAPE_TIMEOUT_MS, DEFAULT_SSH_ESCAPE_TIMEOUT_MS);
}

/**
 * How long a bracketed paste may go without input before it has stalled; it stays a paste, and is emitted without its
 * end marker after `PASTE_LOST_END_IDLE_TIMEOUTS` times as long.
 */
export function resolvePasteTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return resolveTimeoutMs(env, "OCTOCODE_TUI_PASTE_TIMEOUT", PASTE_IDLE_TIMEOUT_MS, DEFAULT_SSH_PASTE_TIMEOUT_MS);
}
