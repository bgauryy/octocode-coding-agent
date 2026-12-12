import fs from "node:fs";
import path from "node:path";

/** Bytes under `target` (itself when a file or link), counted with `lstat`; entries that vanish or cannot be read count 0. */
export async function pathSize(target: string): Promise<number> {
	let stat: fs.Stats;
	try {
		stat = await fs.promises.lstat(target);
	} catch {
		return 0;
	}
	return sizeFromStat(target, stat);
}

export async function sizeFromStat(target: string, stat: fs.Stats): Promise<number> {
	if (!stat.isDirectory()) return stat.size;
	const names = await fs.promises.readdir(target).catch((): string[] => []);
	let total = 0;
	for (const name of names) total += await pathSize(path.join(target, name));
	return total;
}
