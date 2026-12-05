import path from "node:path";
import { leaseKind } from "../session/reservations.ts";
import { resolveLockPath } from "../routing.ts";
import { RESERVED_PATHS_ENV } from "../store/env.ts";

/** The paths a parent reserved for this subagent (`RESERVED_PATHS_ENV`); empty for any other session or a value that is no list of strings. */
function grantedPaths(env: NodeJS.ProcessEnv): string[] {
	const raw = env[RESERVED_PATHS_ENV];
	if (!raw) return [];
	let list: unknown;
	try {
		list = JSON.parse(raw);
	} catch {
		return [];
	}
	return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * The `asked` paths that no path the parent reserved for this subagent covers: the same file, or inside a reserved tree
 * (a trailing `/`). Empty when the session has no such reservation, which a lock cannot widen.
 */
export function pathsBeyondBrief(env: NodeJS.ProcessEnv, cwd: string | undefined, asked: readonly string[]): string[] {
	const granted = grantedPaths(env).map((entry) => ({
		path: resolveLockPath(cwd, entry),
		tree: leaseKind(entry) === "tree",
	}));
	if (granted.length === 0) return [];
	return asked.filter((entry) => {
		const wanted = resolveLockPath(cwd, entry);
		return !granted.some(
			(grant) =>
				grant.path === wanted || (grant.tree && wanted.startsWith(grant.path.replace(/[\\/]+$/, "") + path.sep)),
		);
	});
}

/** What a lock's result adds once the parent was told. */
const BEYOND_BRIEF_RESULT =
	" Your coordinator was told these paths are beyond your brief; wait for its yes before editing them.";

/** The slice of the team a beyond-brief report needs. */
interface BriefTeam {
	readonly id: string | undefined;
	beyondBrief(paths: readonly string[]): string[];
	send(to: string, text: string, options: { from?: string }): Promise<object>;
}

/**
 * After a lock: a subagent tells its parent when `paths` go beyond the paths reserved for it, so a reservation never
 * widens unseen. Returns the note for the lock's result once told; empty when nothing went beyond or the parent was not
 * reached (the lock stands).
 */
export async function tellParentBeyondBrief(
	team: BriefTeam,
	paths: readonly string[],
	reason: string,
): Promise<string> {
	const beyond = team.beyondBrief(paths);
	if (beyond.length === 0) return "";
	const sent = await team.send("parent", beyondBriefNote(beyond, reason), team.id ? { from: team.id } : {});
	return "error" in sent ? "" : BEYOND_BRIEF_RESULT;
}

/** The line a child sends its parent when its lock went past the paths reserved for it. */
const beyondBriefNote = (paths: readonly string[], reason: string): string =>
	`Locked beyond the paths reserved for me: ${paths.map((entry) => `\`${entry}\``).join(", ")} (${reason}). Say if I should release them.`;
