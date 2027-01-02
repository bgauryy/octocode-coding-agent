/**
 * Whether the terminal client started this process. `octocode-tui` runs Node as its host and passes the channel as an
 * inherited fd (`crates/octocode-tui/src/launcher.rs`); the process's own stdin is /dev/null and its stdout a pipe, so
 * "is there a terminal" is answered by the channel, not by `isTTY`.
 */

/** The environment variable the launcher sets to name the host channel's fd. */
const HOST_FD_ENV = "OCTOCODE_TERMINAL_HOST_FD";

/** The fd `claimHostChannel` took out of this process's environment. */
let claimed: number | undefined;

/**
 * Takes the channel out of this process's environment, once at startup. The fd belongs to this process alone: a child
 * (subagent, shell command, hook, MCP server) that inherited the variable would take itself for the terminal's host.
 */
export function claimHostChannel(): void {
	claimed = hostChannelFd();
	delete process.env[HOST_FD_ENV];
}

/** The channel's fd when this process is a terminal host started by the launcher; undefined otherwise. */
export function hostChannelFd(env: NodeJS.ProcessEnv = process.env): number | undefined {
	if (env === process.env && claimed !== undefined) return claimed;
	const value = env[HOST_FD_ENV];
	if (value === undefined || !/^\d+$/.test(value)) return undefined;
	return Number(value);
}
