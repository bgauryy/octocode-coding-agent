import { requireRustCoreNapi } from "../../../core/rust-core/napi-bridge.ts";

/** What the native watcher reports once a path has settled: the absolute path that changed, and whether it still exists. */
export interface DirEvent {
	file: string;
	exists: boolean;
	at: number;
}

/** The Rust directory watcher of one session root: it watches, filters (tooling folders, `.gitignore`, temp and short-lived hidden files) and settles; only what passes reaches `onEvents`. */
export interface NativeDirWatch {
	/** Watches `dir` (its entries, or every depth with `recursive`); throws when it cannot (the folder is missing). */
	watch(dir: string, recursive: boolean): void;
	unwatch(dir: string): void;
	/** The absolute files the session holds: never filtered as noise. */
	setHeld(files: string[]): void;
	stop(): void;
}

/** Settle window of the native watcher: a path is reported once it was quiet this long. */
const SETTLE_MS = 500;

/** Opens the addon's watcher for `root`. A missing addon throws `RustRuntimeMissingError`: there is no TypeScript copy. */
export function openDirWatch(root: string, onEvents: (events: DirEvent[]) => void): NativeDirWatch {
	const native = new (requireRustCoreNapi().DirWatch)(root, SETTLE_MS, (batch) => {
		const rows = JSON.parse(batch) as Array<{ path: string; exists: boolean; atMs: number }>;
		onEvents(rows.map((row) => ({ file: row.path, exists: row.exists, at: row.atMs })));
	});
	return {
		watch: (dir, recursive) => native.watch(dir, recursive),
		unwatch: (dir) => native.unwatch(dir),
		setHeld: (files) => native.setHeld(files),
		stop: () => native.stop(),
	};
}
