/**
 * `fs.read`, `fs.list` and `fs.exists` for `codemode` scripts, answered by the host so the executor process needs no
 * read access to the workspace. A path must lie inside the workspace root, before and after symlinks are followed; the
 * credential and token paths the command sandbox closes stay closed; and the session's permission rules decide as for a
 * `read` call. A rule that denies refuses; one that asks refuses too, pointing the script at a tool, which asks.
 */
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { isWithin } from "@octocodeai/octocode-common/paths";
import { workspaceRoot } from "../../../../utils/git-repository.ts";
import { credentialPaths } from "../../../permission/sandbox/policy.ts";
import { CODEMODE_LIMITS } from "./protocol.ts";

/** How the session's permission rules answer a read of `file` (`evaluate` of the source policy for a `read` call). */
export type ReadRule = (file: string, cwd: string) => "allow" | "deny" | "ask" | "none" | "unsupported";

export interface WorkspaceFiles {
	read(args: unknown, signal?: AbortSignal): string;
	list(args: unknown, signal?: AbortSignal): Array<{ name: string; type: "file" | "dir" | "link" | "other" }>;
	exists(args: unknown, signal?: AbortSignal): boolean;
}

const pathArg = (args: unknown, fallback?: string): string => {
	const raw = typeof args === "object" && args !== null ? (args as { path?: unknown }).path : undefined;
	const value = raw === undefined ? fallback : raw;
	if (typeof value !== "string" || value.length === 0) throw new Error("path must be a non-empty string");
	return value;
};

const missing = (error: unknown): boolean =>
	(error as NodeJS.ErrnoException)?.code === "ENOENT" || (error as NodeJS.ErrnoException)?.code === "ENOTDIR";

/** The reader for a script started in `cwd`: its workspace is `cwd`'s repository root, else `cwd`. */
export function workspaceFiles(cwd: string, rule: ReadRule): WorkspaceFiles {
	const root = canonicalPath(workspaceRoot(cwd) ?? cwd);
	const closed = credentialPaths().map((entry) => canonicalPath(entry));
	const check = (raw: string): string => {
		// The spelling first, so a path outside the workspace is refused whether or not it exists.
		const spelled = canonicalPath(path.resolve(cwd, raw));
		if (!isWithin(spelled, root))
			throw new Error(`${raw} is outside the workspace (${root}); read it with a tool, which asks`);
		const file = fs.realpathSync.native(spelled);
		if (!isWithin(file, root))
			throw new Error(`${raw} links outside the workspace (${root}); read it with a tool, which asks`);
		if (closed.some((entry) => isWithin(file, entry))) throw new Error(`${raw} holds credentials and is not readable`);
		const decision = rule(file, cwd);
		if (decision === "deny") throw new Error(`a permission rule denies reading ${raw}`);
		if (decision === "ask" || decision === "unsupported")
			throw new Error(`a permission rule asks before reading ${raw}; read it with a tool, which asks`);
		return file;
	};
	return {
		read(args, signal) {
			signal?.throwIfAborted();
			const raw = pathArg(args);
			const file = check(raw);
			const stat = fs.statSync(file);
			if (!stat.isFile()) throw new Error(`${raw} is not a file`);
			if (stat.size > CODEMODE_LIMITS.maxReadBytes)
				throw new Error(`${raw} is ${stat.size} bytes; fs.read returns at most ${CODEMODE_LIMITS.maxReadBytes}`);
			return fs.readFileSync(file, "utf8");
		},
		list(args, signal) {
			signal?.throwIfAborted();
			const raw = pathArg(args, ".");
			const dir = check(raw);
			const entries: fs.Dirent[] = [];
			const handle = fs.opendirSync(dir);
			try {
				for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
					if (entries.length >= CODEMODE_LIMITS.maxListEntries)
						throw new Error(
							`${raw} has more than ${CODEMODE_LIMITS.maxListEntries} entries; fs.list returns at most that many`,
						);
					entries.push(entry);
				}
			} finally {
				handle.closeSync();
			}
			signal?.throwIfAborted();
			return entries
				.map((entry) => ({
					name: entry.name,
					type: entry.isFile()
						? ("file" as const)
						: entry.isDirectory()
							? ("dir" as const)
							: entry.isSymbolicLink()
								? ("link" as const)
								: ("other" as const),
				}))
				.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		},
		exists(args, signal) {
			signal?.throwIfAborted();
			const raw = pathArg(args);
			try {
				check(raw);
				return true;
			} catch (error) {
				if (missing(error)) return false;
				throw error;
			}
		},
	};
}
