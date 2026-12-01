import { setTimeout as sleep } from "node:timers/promises";
import { compactions, transcriptSearch, writerErrorKind } from "../../../../../db/src/api.ts";
import { sharedAgentDb, sharedTranscriptWriter } from "../../../storage/database.ts";
import { historyFiles, historyScope } from "../transcripts.ts";
import { backfillVectors } from "../vectors/backfill.ts";
import { syncArchiveIndex } from "./client.ts";

/** How long after a session starts its background index sync waits, so it does not compete with startup work. */
const STARTUP_DELAY_MS = 30_000;
/** Time one repair step holds the thread, and the pause after it. */
const REPAIR_STEP_MS = 50;
const REPAIR_PAUSE_MS = 25;
/** Steps one repair takes at most: a mirror too large for it is finished by the next session's repair. */
const REPAIR_MAX_STEPS = 2_000;

/**
 * Brings the transcript and summary indexes of the mirror level with what is stored: the summary index is made and
 * filled, the transcript index made and its older entries filed in short steps that run on the mirror writer thread
 * (falling back to this thread only when the writer is unavailable). Every session's entries are filed (the index holds
 * all, searches narrow by the searching workspace's sessions), so this serves every workspace and widens no search.
 */
export async function repairRecallIndexes(signal?: AbortSignal): Promise<void> {
	for (let step = 0; step < REPAIR_MAX_STEPS; step++) {
		signal?.throwIfAborted();
		let done = false;
		try {
			done = (await sharedTranscriptWriter().submit({ kind: "repair-search", budgetMs: REPAIR_STEP_MS })) === "current";
		} catch (error) {
			if (writerErrorKind(error) !== "unavailable") throw error;
			const db = sharedAgentDb().mirror.db;
			compactions.ensureIndex(db);
			done = transcriptSearch.repair(db, REPAIR_STEP_MS);
		}
		if (done) return;
		await sleep(REPAIR_PAUSE_MS, undefined, { ref: false });
	}
}

/** Records one startup pass embeds, and passes at most: a larger backlog is finished by the next sessions. */
const EMBED_PER_PASS = 500;
const EMBED_MAX_PASSES = 40;

/** Embeds the recall stores' records that have no vector yet, in passes that give the machine back between them. */
export async function embedRecallStores(cwd: string, signal?: AbortSignal): Promise<void> {
	for (let pass = 0; pass < EMBED_MAX_PASSES; pass++) {
		const { embedded, pending } = await backfillVectors(cwd, {
			maxDocs: EMBED_PER_PASS,
			...(signal ? { signal } : {}),
		});
		if (embedded === 0 || pending === 0) return;
		await sleep(REPAIR_PAUSE_MS * 20, undefined, { ref: false });
	}
}

/**
 * Repairs the indexes once, in the background, some time after the session starts: segments are indexed when written
 * (`client.ts`) and transcripts and summaries when stored, so this catches what other processes or older versions
 * wrote. Errors are left to the next search, which reports what it cannot read.
 */
export function scheduleArchiveIndexSync(cwd: string): void {
	const timer = setTimeout(() => {
		void Promise.resolve()
			.then(() =>
				syncArchiveIndex(
					historyFiles(historyScope(cwd)).map(({ file }) => file),
					{ prune: true },
				),
			)
			.then(() => repairRecallIndexes())
			.then(() => embedRecallStores(cwd))
			.catch(() => undefined);
	}, STARTUP_DELAY_MS);
	timer.unref();
}
