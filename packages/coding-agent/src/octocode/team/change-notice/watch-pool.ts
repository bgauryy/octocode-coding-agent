import { activeDirWatchers, watchDirectory } from "@octocodeai/octocode-common/dir-watch";
import fs from "node:fs";
import path from "node:path";
import { OCTOCODE_DIR } from "../../shared/home.ts";

/** What a directory watcher reports: the absolute path that may have changed, and whether it still exists. */
export interface DirEvent {
	file: string;
	exists: boolean;
	at: number;
}

type Listener = (event: DirEvent) => void;

/** Folders no session holds work in: their churn is tooling, not someone's edit. */
const IGNORED = new Set([".git", "node_modules", "target", OCTOCODE_DIR]);

const ignored = (relative: string): boolean => relative.split(/[\\/]/).some((part) => IGNORED.has(part));

/**
 * Directory watches of the process, taken from the shared pool of `@octocodeai/octocode-common/dir-watch`: one native
 * watcher per directory and depth however many sessions of the process hold something there, kept open for a while after
 * the last one leaves (closing one blocks the thread on macOS). `subscribe` filters the folders no session works in and
 * adds the path and existence a listener needs.
 */
class WatchPool {
	/** Calls `listener` for each change under `dir` (its direct entries, or every depth with `recursive`); returns the stop. */
	subscribe(dir: string, recursive: boolean, listener: Listener): () => void {
		try {
			return watchDirectory(
				dir,
				(_kind, name) => {
					if (name === null || ignored(name)) return;
					const file = path.join(dir, name);
					listener({ file, exists: fs.existsSync(file), at: Date.now() });
				},
				{ recursive },
			);
		} catch (error) {
			// A folder that does not exist (yet) has nothing to watch; the next refresh tries again.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return () => undefined;
			throw error;
		}
	}

	/** How many directory watchers are in use: one per watched directory, however many sessions listen. */
	get size(): number {
		return activeDirWatchers();
	}
}

/** The process's one pool. */
export const watchPool = new WatchPool();
