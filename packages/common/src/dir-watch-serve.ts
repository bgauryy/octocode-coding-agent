/**
 * The native directory watchers of `dir-watch.ts`, as a function of reports out and requests in: the worker thread runs it
 * over its port (`dir-watch-worker.ts`), and a test can run it on the calling thread (`useDirWatchThread`). Imports only
 * Node built-ins and never touches a port, so loading it starts nothing.
 */
import fs from "node:fs";

/** What the main thread asks for: a watcher by the number it gave it, or every watcher closed. */
export type DirWatchCommand =
	| { type: "watch"; id: number; directory: string; recursive: boolean }
	| { type: "unwatch"; id: number }
	| { type: "closeAll" };

/** What this thread reports: a change, a watcher that failed (it is closed), or that the commands so far were carried out. */
export type DirWatchReport =
	| { type: "event"; id: number; kind: fs.WatchEventType; name: string | null }
	| { type: "error"; id: number }
	| { type: "settled"; token: number };

export type DirWatchRequest = DirWatchCommand | { type: "settle"; token: number };

/**
 * Opens and closes watchers as asked and reports what they see; returns the handler of requests. Closing a watcher can
 * block its thread for seconds on macOS (the FSEvents daemon must answer), so the caller of this runs it where nothing waits.
 */
export function serveDirWatch(report: (message: DirWatchReport) => void): (message: DirWatchRequest) => void {
	const watchers = new Map<number, fs.FSWatcher>();
	const close = (id: number) => {
		const watcher = watchers.get(id);
		watchers.delete(id);
		try {
			watcher?.close();
		} catch {
			// Already closed.
		}
	};
	return (message) => {
		switch (message.type) {
			case "watch": {
				const { id, directory, recursive } = message;
				try {
					const watcher = fs.watch(directory, { persistent: false, recursive }, (kind, name) =>
						report({ type: "event", id, kind, name: name === null ? null : String(name) }),
					);
					watcher.on("error", () => {
						close(id);
						report({ type: "error", id });
					});
					watchers.set(id, watcher);
				} catch {
					report({ type: "error", id });
				}
				return;
			}
			case "unwatch":
				close(message.id);
				return;
			case "closeAll":
				for (const id of [...watchers.keys()]) close(id);
				return;
			case "settle":
				report({ type: "settled", token: message.token });
				return;
		}
	};
}
