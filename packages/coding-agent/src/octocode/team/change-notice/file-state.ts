import fs from "node:fs";
import path from "node:path";
import type { DirEvent } from "./watch-pool.ts";

const MAX_FOLDER_FILES = 64;
/** A file's identity and content stamp, or undefined when it is missing. */
export interface Signature {
	key: string;
	mtime: number;
}
function signature(file: string): Signature | undefined {
	const stats = fs.statSync(file, { throwIfNoEntry: false });
	return stats && { key: `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}:${stats.ino}`, mtime: stats.mtimeMs };
}

export const pathIsDir = (absolute: string): boolean =>
	fs.statSync(absolute, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Backstops the first files of a held file's folder: a folder sibling's change is seen even when the watcher is silent. */
export function trackFolder(dir: string, track: (file: string) => void): void {
	// A held file in a folder not made yet: nothing beside it to watch.
	if (!pathIsDir(dir)) return;
	const entries = fs.readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
	let count = 0;
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		track(path.join(dir, entry.name));
		if (++count === MAX_FOLDER_FILES) break;
	}
}

/** Last observed state for the current file sample, including held paths that do not exist yet. */
export class FileState {
	private readonly signatures = new Map<string, Signature | undefined>();
	private readonly selected = new Set<string>();
	private readonly missing = new Set<string>();

	begin() {
		this.selected.clear();
	}

	track(file: string) {
		this.selected.add(file);
		if (!this.signatures.has(file)) this.signatures.set(file, signature(file));
	}

	prune(beside: (file: string) => boolean) {
		for (const [file, seen] of this.signatures)
			if (!this.selected.has(file) && (!seen || !beside(file))) this.signatures.delete(file);
	}

	/** Watcher events advance the same baseline, so a later silent edit still counts. */
	scan(now: () => number, saw: (event: DirEvent, scanned?: Signature) => void) {
		for (const [file, seen] of this.signatures) {
			const next = signature(file);
			if (next?.key !== seen?.key) saw({ file, exists: !!next, at: next?.mtime ?? now() }, next);
			// A sibling displaced from the folder sample gets one final scan to catch deletions.
			if (!this.selected.has(file)) this.signatures.delete(file);
		}
	}

	/** Returns whether this path was previously missing. Keep bounded deletion history for directory watches. */
	observe(event: DirEvent, scanned: Signature | undefined, limit: number): boolean {
		const tracked = this.signatures.has(event.file);
		const wasMissing = this.missing.has(event.file) || (tracked && !this.signatures.get(event.file));
		if (tracked) this.signatures.set(event.file, event.exists ? (scanned ?? signature(event.file)) : undefined);
		if (event.exists) this.missing.delete(event.file);
		else {
			this.missing.add(event.file);
			if (this.missing.size > limit) this.missing.delete(this.missing.values().next().value!);
		}
		return wasMissing;
	}
}
