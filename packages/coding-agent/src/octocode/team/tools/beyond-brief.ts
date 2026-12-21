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

/** Formats `entry` relative to `root` when it lies inside the checkout root; preserves trailing `/` for trees. */
function displayPath(root: string | undefined, entry: string): string {
	if (!root) return entry;
	const trailing = /[\\/]$/.test(entry);
	const rel = path.relative(path.resolve(root), path.resolve(root, entry));
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return entry;
	const posix = rel.split(path.sep).join("/");
	return trailing ? `${posix}/` : posix;
}

const TEST_STEM_RE = /^(.*?)(?:\.(?:test|spec))?\.[cm]?[jt]sx?$/i;
const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)tests?\/.*\.[cm]?[jt]sx?)$/i;

function packagePrefix(posixPath: string): string {
	const match = /^((?:packages|crates|apps)\/[^/]+\/)/.exec(posixPath);
	return match ? match[1] : "";
}

/** True when `wanted` is the direct unit-test mirror of a reserved source path in the same package/root. */
function isSiblingTestOfGrant(wanted: string, grantPath: string, grantTree: boolean): boolean {
	const wPosix = wanted.split(path.sep).join("/");
	if (!TEST_FILE_RE.test(wPosix)) return false;
	const gPosix = grantPath
		.replace(/[\\/]+$/, "")
		.split(path.sep)
		.join("/");
	if (packagePrefix(wPosix) !== packagePrefix(gPosix)) return false;
	if (grantTree) {
		const srcMarker = "/src/";
		const idx = gPosix.lastIndexOf(srcMarker);
		if (idx >= 0) {
			const pkgRoot = gPosix.slice(0, idx + 1);
			return wPosix.startsWith(`${pkgRoot}test/`) || wPosix.startsWith(`${pkgRoot}tests/`);
		}
		return false;
	}
	const wBase = TEST_STEM_RE.exec(path.posix.basename(wPosix))?.[1];
	const gBase = TEST_STEM_RE.exec(path.posix.basename(gPosix))?.[1];
	return Boolean(wBase && gBase && (wBase === gBase || wBase.startsWith(`${gBase}-`) || wBase.startsWith(`${gBase}.`)));
}

/**
 * The `asked` paths that no path the parent reserved for this subagent covers: the same file, inside a reserved tree
 * (a trailing `/`), or a direct sibling test mirror of a reserved source file/tree. Empty when the session has no such
 * reservation, which a lock cannot widen.
 */
export function pathsBeyondBrief(env: NodeJS.ProcessEnv, cwd: string | undefined, asked: readonly string[]): string[] {
	const granted = grantedPaths(env).map((entry) => ({
		path: resolveLockPath(cwd, entry),
		tree: leaseKind(entry) === "tree",
	}));
	if (granted.length === 0) return [];
	return asked
		.filter((entry) => {
			const wanted = resolveLockPath(cwd, entry);
			return !granted.some(
				(grant) =>
					grant.path === wanted ||
					(grant.tree && wanted.startsWith(grant.path.replace(/[\\/]+$/, "") + path.sep)) ||
					isSiblingTestOfGrant(wanted, grant.path, grant.tree),
			);
		})
		.map((entry) => displayPath(cwd, entry));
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
	root?: string,
): Promise<string> {
	const beyond = team.beyondBrief(paths).map((entry) => displayPath(root, entry));
	if (beyond.length === 0) return "";
	const sent = await team.send("parent", beyondBriefNote(beyond, reason), team.id ? { from: team.id } : {});
	return "error" in sent ? "" : BEYOND_BRIEF_RESULT;
}

/** The line a child sends its parent when its lock went past the paths reserved for it. */
const beyondBriefNote = (paths: readonly string[], reason: string): string =>
	`Locked beyond the paths reserved for me: ${paths.map((entry) => `\`${entry}\``).join(", ")} (${reason}). Say if I should release them.`;
