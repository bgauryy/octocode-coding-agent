import { agentEvents, sessions, type Db } from "../../../../db/src/api.ts";
import { sessionRunningPid } from "../shared/session-liveness.ts";

/**
 * Whether `name` is an agent of the workspace or a session with a row: only their end can ever be seen (`peerEnd`), so a
 * wait for any other name would hold until its deadline.
 */
export function peerKnown(db: Db, machine: Db, workspace: string, name: string): boolean {
	return (
		agentEvents.list(db, workspace, Number.MAX_SAFE_INTEGER, 1, { agentId: name }).length > 0 ||
		sessions.pidOf(machine, name) !== undefined
	);
}

/**
 * Whether peer `name` has ended: an agent id whose latest `delete` event is newer than its latest `create` (a resumed run), or a main session id whose `sessions`
 * row no longer names a running process (the liveness `/resume` and backlog claims use). An unknown name has not ended.
 * `db` holds the workspace's agent events, `machine` the session rows.
 */
export function peerEnd(
	db: Db,
	machine: Db,
	workspace: string,
	name: string,
): { reason: string; detail?: string } | undefined {
	const [event] = agentEvents.list(db, workspace, Number.MAX_SAFE_INTEGER, 1, { agentId: name, eventType: "delete" });
	// A resumed agent joins again under its name: only a delete after its latest join means its current run ended.
	const [joined] = event
		? agentEvents.list(db, workspace, Number.MAX_SAFE_INTEGER, 1, { agentId: name, eventType: "create" })
		: [];
	if (event && !(joined && joined.seq > event.seq)) {
		const { reason, detail } = event.data;
		return {
			reason: typeof reason === "string" ? reason : "ended",
			...(typeof detail === "string" ? { detail } : {}),
		};
	}
	if (sessions.pidOf(machine, name) && sessionRunningPid(machine, name, true) === undefined)
		return { reason: "session ended" };
	return undefined;
}
