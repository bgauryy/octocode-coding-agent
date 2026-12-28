import fs from "node:fs";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import {
	expire,
	maintenance,
	sessions,
	transcripts as mirror,
	transactionWhenReady,
	type ExpireCounts,
} from "../../../../db/src/api.ts";
import { DAY_MS } from "../shared/util.ts";
import { processAlive } from "../shared/process.ts";
import { idleSince, rootBinding, sidecarStamp, strictlyInside, entryStamp } from "./sweep-fs.ts";
import { running, uncertainFiles, confirmedMissing } from "./sweep-listing.ts";
import type { SessionIndex } from "./store.ts";
import { removeSessions } from "./remove.ts";
import type { SweepCandidate, SweepFailure, SweepPlan, SweepResult } from "./sweep-types.ts";

/** Why `candidate` no longer qualifies since the plan, or undefined when it still does. Same measures as `planSweep`. */
async function changedSincePlan(candidate: SweepCandidate): Promise<string | undefined> {
	if (candidate.rootBinding !== undefined && (await rootBinding(candidate.root)) !== candidate.rootBinding)
		return "directory changed after the plan";
	if (candidate.mtime !== undefined) {
		const stat = await fs.promises.lstat(candidate.path).catch(() => undefined);
		if (
			!stat?.isFile() ||
			stat.mtimeMs !== candidate.mtime ||
			(candidate.stamp !== undefined && entryStamp(stat) !== candidate.stamp)
		)
			return "transcript written after the plan";
	}
	if (candidate.pid !== undefined && (candidate.pid === process.pid || processAlive(candidate.pid)))
		return `process ${candidate.pid} is running again`;
	if (candidate.idleBefore !== undefined && !(await idleSince(candidate.path, candidate.idleBefore, candidate.stamp)))
		return "written after the plan";
	return undefined;
}

/**
 * Removes what `plan` lists, each path on its own so one failure never stops the rest. A path outside its root is
 * refused (reported as a failure); nothing is followed through a link. Before anything is removed every candidate is
 * checked against the present: a session that became the current one or is running (read fresh from the index), whose
 * transcript was written after the plan, or any age-based entry (output, scratch, `_pid-<n>` folder) written to or
 * revived since is left alone, the whole session with it, and its rows stay (`skipped`, not `failed`). Transcripts go
 * through `removeSessions` (the code the delete commands use), after the other candidates of their session; a
 * session's database rows go only when every candidate of that session was removed. Never rejects.
 */
export async function applySweep(
	index: SessionIndex,
	plan: SweepPlan,
	options: { current?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<SweepResult> {
	const result: SweepResult = {
		removed: [],
		skipped: [],
		failed: [],
		forgotten: [],
		expired: { transcripts: 0, entries: 0, events: 0, timers: 0 },
	};
	const failedSessions = new Set<string>();
	const skippedSessions = new Set<string>();
	const fail = (candidate: SweepCandidate, error: unknown) => {
		result.failed.push({ path: candidate.path, error: errorMessage(error) });
		if (candidate.session) failedSessions.add(candidate.session);
	};

	const skipSession = (id: string, reason: string) => {
		if (!skippedSessions.has(id)) result.skipped.push({ path: `session ${id}`, reason });
		skippedSessions.add(id);
	};
	const skip = (candidate: SweepCandidate, reason: string) => {
		if (candidate.session) skipSession(candidate.session, reason);
		else result.skipped.push({ path: candidate.path, reason });
	};
	const plannedMirrors = new Map(plan.mirrorFiles);
	const owners = new Map(plan.owners.map((row) => [row.id, row]));
	const snapshot = (ids: readonly string[]) =>
		new Map(sessions.retentionRows(index.agent.db, ids).map((row) => [row.id, row]));
	const protectedSession = (id: string, rows?: ReturnType<typeof snapshot>) => {
		if (skippedSessions.has(id)) return true;
		const row = rows ? rows.get(id) : sessions.retentionRow(index.agent.db, id);
		const owner = owners.get(id);
		if (id === options.current) skipSession(id, "became the current session");
		else if (running(row)) skipSession(id, "is running");
		else if (!rows && mirror.stamp(index.agent.mirror.db, id)?.file !== plannedMirrors.get(id))
			skipSession(id, "transcript mirror location changed");
		else if (row?.workspace_id !== owner?.workspace_id || row?.file !== owner?.file || row?.dir !== owner?.dir)
			skipSession(id, "session ownership or location changed");
		return skippedSessions.has(id);
	};
	const plannedSessions = new Set([
		...plan.candidates.flatMap(({ session }) => (session ? [session] : [])),
		...plan.forgets.map(({ id }) => id),
		...plan.orphans,
	]);

	const checkMirrors = (ids: readonly string[]) => {
		const actual = mirror.filePaths(index.agent.mirror.db, ids);
		for (const id of ids)
			if (actual.get(id) !== plannedMirrors.get(id)) skipSession(id, "transcript mirror location changed");
	};
	checkMirrors([...plannedSessions]);
	const initial = snapshot([...plannedSessions]);
	for (const id of plannedSessions) protectedSession(id, initial);
	for (const candidate of plan.candidates) {
		// Standalone entries are checked at removal. Session entries also need a group preflight.
		if (!candidate.session || skippedSessions.has(candidate.session)) continue;
		const reason = await changedSincePlan(candidate);
		if (reason) skip(candidate, reason);
	}
	const live = plan.candidates.filter((candidate) => !(candidate.session && skippedSessions.has(candidate.session)));
	// Keep transcript folders with their owner until its turn in the removal batch.
	const transcripts = new Map<string, SweepCandidate>();
	const folders = new Map<string, SweepCandidate[]>();
	for (const candidate of live) {
		if (candidate.kind === "transcript" && candidate.session) transcripts.set(candidate.session, candidate);
	}
	const removePath = async (candidate: SweepCandidate) => {
		try {
			if (candidate.session && candidate.kind === "session-folder" && !transcripts.has(candidate.session)) {
				const id = candidate.session;
				const file = owners.get(id)?.file ?? plannedMirrors.get(id);
				if (file != null && !(await confirmedMissing(file, plan.childRoots)))
					skipSession(id, "transcript absence could not be confirmed");
			}
			const reason = await changedSincePlan(candidate);
			if (reason) {
				skip(candidate, reason);
				return;
			}
			if (candidate.session && protectedSession(candidate.session)) return;
			if (!strictlyInside(candidate.root, candidate.path)) throw new Error(`refusing a path outside ${candidate.root}`);
			await fs.promises.rm(candidate.path, { recursive: true, force: true });
			result.removed.push(candidate);
		} catch (error) {
			fail(candidate, error);
		}
	};
	for (const candidate of live) {
		if (candidate.kind === "transcript") continue;
		const id = candidate.session;
		if (id && candidate.kind === "session-folder" && transcripts.has(id)) {
			const group = folders.get(id) ?? [];
			group.push(candidate);
			folders.set(id, group);
		} else await removePath(candidate);
	}
	const stamps = new Map<string, string>();
	const canRemoveSibling = async (id: string, file: string) => {
		const expected = stamps.get(file);
		if (!expected || (await sidecarStamp(file)) !== expected)
			skipSession(id, "transcript sidecar changed after the plan");
		return !protectedSession(id);
	};
	const prepare = async (id: string, siblings: readonly string[]) => {
		const transcript = transcripts.get(id)!;
		if (!strictlyInside(transcript.root, transcript.path)) {
			fail(transcript, new Error(`refusing a path outside ${transcript.root}`));
			return false;
		}
		stamps.clear();
		const expected = transcript.sidecars ?? [];
		if (expected.length !== siblings.length) {
			skipSession(id, "transcript sidecars changed after the plan");
			return false;
		}
		for (const entry of expected) stamps.set(entry.path, entry.stamp);
		for (const file of siblings) if (!(await canRemoveSibling(id, file))) return false;
		// Recheck between asynchronous removals. A previous session can take long enough for this one to resume.
		for (const candidate of [...(folders.get(id) ?? []), transcript]) {
			if (failedSessions.has(id) || protectedSession(id)) return false;
			const reason = await changedSincePlan(transcript);
			if (reason) {
				skip(transcript, reason);
				return false;
			}
			if (candidate === transcript) break;
			await removePath(candidate);
		}
		return !protectedSession(id);
	};
	const removal = await removeSessions(
		index,
		Array.from(transcripts, ([id, candidate]) => ({ id, file: candidate.path })),
		{
			sweep: { prepare, canRemoveSibling, canRemove: (id) => !protectedSession(id) },
			...(options.current ? { current: options.current } : {}),
			...(options.env ? { env: options.env } : {}),
		},
	);
	for (const id of removal.removed) result.removed.push(transcripts.get(id)!);
	result.forgotten.push(...removal.removed);
	for (const refusal of removal.refused) result.skipped.push({ path: `session ${refusal.id}`, reason: refusal.reason });
	for (const failure of removal.failed) result.failed.push({ path: failure.path, error: failure.error });

	for (const id of await uncertainFiles(owners, plannedMirrors, plan.orphans, plan.childRoots))
		skipSession(id, "transcript absence could not be confirmed");
	checkMirrors(plan.orphans);
	const rest = plan.forgets
		.filter(({ id }) => !failedSessions.has(id) && !skippedSessions.has(id) && !transcripts.has(id))
		.map(({ id }) => id);
	if (rest.length > 0) {
		try {
			// Extras only: the transcript mirror outlives the file and ages out through `expire.orphans`.
			const forgotten = await transactionWhenReady(index.agent, () => {
				const liveRows = snapshot(rest);
				const idle = rest.filter((id) => !protectedSession(id, liveRows));
				for (const id of idle) index.forget(id);
				return idle;
			});
			for (const id of forgotten) result.forgotten.push(id);
		} catch (error) {
			result.failed.push({ path: "agent database", error: errorMessage(error) });
		}
	}
	const orphanRows = snapshot(plan.orphans);
	// A successful forget can remove the row or retain it for durable mirror data.
	for (const id of result.forgotten) if (!orphanRows.has(id)) owners.delete(id);
	const orphans =
		plan.retention.days > 0
			? plan.orphans.filter((id) => !failedSessions.has(id) && !protectedSession(id, orphanRows))
			: [];
	const changed = result.removed.length > 0 || result.forgotten.length > 0;
	if (changed || orphans.length) {
		try {
			index.withAllFiles((files) => {
				if (orphans.length)
					result.expired = expire.orphans(
						index.agent.db,
						index.agent.mirror.db,
						orphans,
						plan.at - plan.retention.days * DAY_MS,
						files.slice(1).map((file) => file.db),
					);
				if (changed || expiredRows(result.expired) > 0) {
					// Never wait on another reader or writer during a checkpoint.
					for (const file of files) maintenance.checkpoint(file.db, 0);
					maintenance.checkpoint(index.agent.mirror.db, 0);
				}
			});
		} catch (error) {
			result.failed.push({ path: "agent database", error: errorMessage(error) });
		}
	}
	return result;
}

const expiredRows = ({ entries, events, transcripts, timers }: ExpireCounts) => entries + events + transcripts + timers;
const megabytes = (bytes: number) => (bytes / 1_048_576).toFixed(1);

/** One line for a finished pass, or undefined when it removed and failed nothing. */
export function summarizeSweep(result: SweepResult): string | undefined {
	const count = expiredRows(result.expired);
	if (
		result.removed.length === 0 &&
		result.failed.length === 0 &&
		result.skipped.length === 0 &&
		result.forgotten.length === 0 &&
		count === 0
	)
		return undefined;
	const bytes = result.removed.reduce((sum, candidate) => sum + candidate.bytes, 0);

	const removed = `Octocode cleanup removed ${result.removed.length} items (${megabytes(bytes)} MB) and ${result.forgotten.length} session records${count ? `, expired ${count} old database rows` : ""}`;
	const kept = result.skipped.length > 0 ? `; ${result.skipped.length} changed since the plan and were kept` : "";
	if (result.failed.length === 0) return `${removed}${kept}.`;
	const first: SweepFailure = result.failed[0];
	return `${removed}${kept}; ${result.failed.length} failed, first ${first.path}: ${first.error}.`;
}
