import { canonicalPath } from "../../../common/src/canonical-path.ts";
import { closeSharedConnections } from "../db-shared.ts";
import { DbWriter } from "./client.ts";
import type { DbWriterLocations, DbWriterRole } from "./protocol.ts";
import type { DbWriterStats } from "./status.ts";

// A session can still own a writer after its idle thread retires. Preserve that identity
// without retaining every workspace visited over the lifetime of the process.
const writers = new Map<string, WeakRef<DbWriter>>();
const retired = new FinalizationRegistry<string>((key) => {
	// A new writer may have taken the same path before this callback ran.
	if (!writers.get(key)?.deref()) writers.delete(key);
});

/** The process's writer for this coordination file (bookkeeping, `post`), started at its first command. */
export function sharedDbWriter(locations: DbWriterLocations): DbWriter {
	return shared(locations, "coordination", locations.file);
}

/** The process's writer for this transcript mirror file (`submit`), started at its first command. */
export function sharedMirrorWriter(locations: DbWriterLocations): DbWriter {
	return shared(locations, "mirror", locations.mirrorFile);
}

function shared(locations: DbWriterLocations, role: DbWriterRole, file: string): DbWriter {
	// A raw hit is the stored canonical key itself, so skipping the filesystem walk skips no symlink resolution.
	const existing = writers.get(file)?.deref();
	if (existing) return existing;
	const key = canonicalPath(file);
	let writer = writers.get(key)?.deref();
	if (!writer) {
		writer = new DbWriter(locations, { role });
		writers.set(key, new WeakRef(writer));
		retired.register(writer, key);
	}
	return writer;
}

/** The stats of this process's live shared writers, in the order they started. */
export function dbWriterStats(): DbWriterStats[] {
	const stats: DbWriterStats[] = [];
	for (const ref of writers.values()) {
		const writer = ref.deref();
		if (writer) stats.push(writer.stats());
	}
	return stats;
}

/** Closes all process-owned agent databases and their writers (tests, process exit); the next access opens fresh ones. */
export function closeSharedAgentDb(): void {
	for (const ref of writers.values()) ref.deref()?.close();
	writers.clear();
	closeSharedConnections();
}
