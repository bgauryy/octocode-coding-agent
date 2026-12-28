import { hasTmuxSession, tmuxGlobalOption } from "@octocodeai/octocode-tui";

/** The warning when tmux does not send modified/release keys (`extended-keys` off or non-`csi-u` format); undefined outside tmux or when it cannot be read. */
export async function checkTmuxKeyboardSetup(
	env: NodeJS.ProcessEnv = process.env,
	readOption: (name: string, env?: NodeJS.ProcessEnv) => Promise<string | undefined> = tmuxGlobalOption,
): Promise<string | undefined> {
	if (!hasTmuxSession(env)) return undefined;

	const extendedKeys = await readOption("extended-keys", env);

	// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
	if (extendedKeys === undefined) return undefined;

	if (extendedKeys !== "on" && extendedKeys !== "always") {
		return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` and `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
	}

	const format = await readOption("extended-keys-format", env);
	if (format !== undefined && format !== "" && format !== "csi-u") {
		return `tmux extended-keys-format is "${format}". Key release reports require csi-u. Add \`set -g extended-keys-format csi-u\` to ~/.tmux.conf and restart tmux.`;
	}

	return undefined;
}
