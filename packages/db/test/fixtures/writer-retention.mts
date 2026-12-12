import assert from "node:assert/strict";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { closeSharedAgentDb, dbWriterStats, sharedDbWriter } from "../../src/api.ts";
import { MAX_IDLE_WRITERS } from "../../src/writer/stop.ts";

const dir = process.argv[2];
const writer = (id: number) =>
	sharedDbWriter({
		file: path.join(dir, id + ".db"),
		mirrorFile: path.join(dir, id + ".transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});

const keepAlive = setInterval(() => {}, 60_000);
try {
	const held = writer(0);
	for (let i = 0; i <= MAX_IDLE_WRITERS + 3; i++) {
		await writer(i).post({ kind: "session-end", id: "absent", pid: process.pid });
	}
	// Leave the job that dereferenced the writers and let the retired threads exit.
	for (let i = 0; i < 30; i++) {
		await setImmediate();
		globalThis.gc!();
		if (dbWriterStats().length === MAX_IDLE_WRITERS + 1) break;
	}
	assert.equal(writer(0), held);
	assert.equal(dbWriterStats().length, MAX_IDLE_WRITERS + 1);
	await held.post({ kind: "session-end", id: "absent", pid: process.pid });
	assert.equal(held.stats().restarts, 0);
} finally {
	clearInterval(keepAlive);
	closeSharedAgentDb();
}
