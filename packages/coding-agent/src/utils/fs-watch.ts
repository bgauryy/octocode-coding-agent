import { type DirListener, watchDirectory } from "@octocodeai/octocode-common/dir-watch";

export const FS_WATCH_RETRY_DELAY_MS = 5000;

/** A directory watch the process shares (`dir-watch.ts` of the common package): stopping it only drops this caller's listener. */
export type StopWatching = () => void;

/** Stops a watch from `watchWithErrorHandler`; a missing one is nothing to stop. */
export function closeWatcher(stop: StopWatching | null | undefined): void {
	stop?.();
}

/**
 * Calls `listener` for changes in directory `path` through the process's shared watcher for it, and `onError` once if
 * that watcher fails or cannot be made. Returns the stop function, or null when the watch could not start.
 */
export function watchWithErrorHandler(path: string, listener: DirListener, onError: () => void): StopWatching | null {
	try {
		return watchDirectory(path, listener, { onError });
	} catch {
		onError();
		return null;
	}
}
