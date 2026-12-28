/**
 * The port a saved configuration change is announced on. The configuration owner (`configuration/`) announces once a
 * write succeeded; the hooks subscribe to run their `ConfigChange` event. A leaf with no imports, so neither side
 * depends on the other. A notice names the source and the file, never a value: what changed can hold secrets.
 */

/** Which file kind changed (the names Claude Code's `ConfigChange` matcher uses). */
type ConfigChangeSource = "user_settings" | "project_settings";

export interface ConfigChangeNotice {
	source: ConfigChangeSource;
	/** The absolute path of the file that was written. */
	file: string;
}

const listeners = new Set<(notice: ConfigChangeNotice) => void>();

/** Calls `listener` for every announced change until the returned function is called. */
export function onConfigChange(listener: (notice: ConfigChangeNotice) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Tells the listeners a configuration file was written. A listener that throws never breaks the write or the others. */
export function announceConfigChange(notice: ConfigChangeNotice): void {
	for (const listener of listeners) {
		try {
			listener(notice);
		} catch {
			// Observers only: a failed observer changes nothing about the write that already succeeded.
		}
	}
}
