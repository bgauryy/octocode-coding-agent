import fs from "node:fs";
import path from "node:path";
import { pathSize, sizeFromStat } from "../shared/path-size.ts";

/** File-system helpers of the sweep: sizes, idleness and containment. None follows a symbolic link. */

export { pathSize };

export async function rootBinding(root: string): Promise<string | undefined> {
	const stat = await realDirectory(root);
	return stat ? [stat.dev, stat.ino, stat.birthtimeMs].join(":") : undefined;
}

export function entryStamp(stat: fs.Stats): string {
	return [stat.dev, stat.ino, stat.birthtimeMs, stat.ctimeMs, stat.size].join(":");
}

/** Reuse the size walk's initial lstat so a backdated replacement cannot pass the age test. */
export async function measureEntry(target: string) {
	// A temporary path may disappear or become unreadable during the size walk.
	const stat = await fs.promises.lstat(target).catch(() => undefined);
	if (!stat) return { bytes: 0, stamp: "unavailable" };
	return { bytes: await sizeFromStat(target, stat), stamp: entryStamp(stat) };
}

export async function sidecarStamp(file: string): Promise<string | undefined> {
	const stat = await fs.promises.lstat(file).catch(() => undefined);
	return stat?.isFile() ? entryStamp(stat) : undefined;
}

export async function plannedSidecars(files: readonly string[]) {
	const result: { path: string; stamp: string }[] = [];
	for (const path of files) {
		const stamp = await sidecarStamp(path);
		if (!stamp) return undefined;
		result.push({ path, stamp });
	}
	return result;
}

/** Whether `target` is strictly inside `root` by path (never `root` itself). A link inside `root` is judged as a name. */
export function strictlyInside(root: string, target: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(target));
	return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

/**
 * Whether nothing at or under `target` was modified after `cutoff` (ms): a folder is as old as its newest file, since a
 * write deep inside does not touch its ancestors. Stops at the first newer entry. Links count by themselves; an entry
 * that cannot be read counts as newer, so an unreadable tree is kept.
 */
export async function idleSince(target: string, cutoff: number, stamp?: string): Promise<boolean> {
	try {
		const stat = await fs.promises.lstat(target);
		if (stamp !== undefined && entryStamp(stat) !== stamp) return false;
		if (stat.mtimeMs > cutoff) return false;
		if (!stat.isDirectory()) return true;
		for (const name of await fs.promises.readdir(target)) {
			if (!(await idleSince(path.join(target, name), cutoff))) return false;
		}
		return true;
	} catch (error) {
		// Gone meanwhile counts as idle (nothing to keep); anything else is unknown, so kept.
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** The `lstat` of `target` when it is a real directory (not a link to one); otherwise undefined. */
export async function realDirectory(target: string): Promise<fs.Stats | undefined> {
	const stat = await fs.promises.lstat(target).catch(() => undefined);
	return stat?.isDirectory() ? stat : undefined;
}
