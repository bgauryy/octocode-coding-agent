/** Values of `DEBUG` or `OCTOCODE_DEBUG` that turn debug mode on; anything else (unset, `0`, a `debug` package pattern) leaves it off. */
const ON = new Set(["1", "true", "yes", "on"]);

/**
 * Whether this run is a debug run (`yarn dev` sets `DEBUG=true`): the main session's prompt gains the `debug` section
 * and the harness logs its warnings, errors, tool failures and monitor findings to `.octocode/REFLECT.md`.
 */
export function debugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return [env.DEBUG, env.OCTOCODE_DEBUG].some((value) => value !== undefined && ON.has(value.trim().toLowerCase()));
}
