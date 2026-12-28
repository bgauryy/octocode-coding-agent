import { processStartTime } from "../../../src/octocode/shared/process.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { isBusy } from "../../../../db/src/api.ts";
import { TeamStore } from "../../../src/octocode/team/store.ts";

/**
 * A process that joins the team under the first of the names n0, n1, … nobody holds yet, prints `joined <name>`, and
 * stays running until its stdin ends (a holder that exits would hand its name to the next joiner). A join that meets a
 * peer's write lock is asked again, as a session does: admission to the database never waits on the main thread.
 */
const [cwd, db] = process.argv.slice(2) as [string, string];
const store = TeamStore.open(cwd, db);
for (let at = 0; ; at += 1) {
	const member: Member = {
		id: `n${at}`,
		role: "worker",
		pid: process.pid,
		status: "idle",
		joinedAt: Date.now(),
		updatedAt: Date.now(),
		toolCalls: 0,
		input: 0,
		cacheRead: 0,
		output: 0,
		cost: 0,
		unpriced: false,
		...(processStartTime(process.pid) ? { started: processStartTime(process.pid)! } : {}),
	};
	let joined: boolean | undefined;
	while (joined === undefined) {
		try {
			joined = store.join(member);
		} catch (error) {
			if (!isBusy(error)) throw error;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	}
	if (joined) {
		process.stdout.write(`joined ${member.id}\n`);
		break;
	}
}
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
