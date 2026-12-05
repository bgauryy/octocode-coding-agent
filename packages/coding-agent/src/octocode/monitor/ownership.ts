import type { MachineProcess } from "../../../../db/src/api.ts";
import { type PsRow, type PsSnapshot, readPsSnapshot } from "../shared/ps-snapshot.ts";

/**
 * Whether one of `culprits` is a background job of this session or runs under one. Pooled subagents share their host's
 * process title, so a title says only which process carries a load; the job pids say which agent started it. A job
 * runs in its own process group (its pid), so a culprit is the job's when its group or a parent up its chain is a job pid.
 */
export async function jobsCarry(
	jobPids: readonly number[],
	culprits: readonly MachineProcess[],
	table: () => Promise<PsSnapshot | undefined> = readPsSnapshot,
): Promise<boolean> {
	if (jobPids.length === 0 || culprits.length === 0) return false;
	const mine = new Set(jobPids);
	const rows = (await table())?.rows;
	for (const culprit of culprits) {
		const seen = new Set<number>();
		let pid: number | undefined = culprit.pid;
		while (pid !== undefined && pid > 0 && !seen.has(pid)) {
			if (mine.has(pid)) return true;
			seen.add(pid);
			const row: PsRow | undefined = rows?.get(pid);
			if (row && mine.has(row.pgid)) return true;
			pid = row ? row.ppid : pid === culprit.pid ? culprit.ppid : undefined;
		}
	}
	return false;
}
