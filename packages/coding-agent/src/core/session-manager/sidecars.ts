import path from "node:path";
const PAID_SUFFIX = ".paid-summary.json";

/** The model's summary paid for by a compaction that did not finish, kept so a resume does not pay again. */
export const paidSummaryFile = (sessionFile: string) => sessionFile + PAID_SUFFIX;

/** The transcript basename for a checkpoint, paid summary or numbered repair backup. */
function transcriptOfSidecar(name: string): string | undefined {
	if (name.endsWith(PAID_SUFFIX)) return name.slice(0, -PAID_SUFFIX.length);
	const suffix = /\.(?:checkpoint-[\w-]+\.md|(?:\d+\.)?bak)$/.exec(name);
	if (!suffix) return undefined;
	return name.slice(0, suffix.index);
}

/** Group sidecar paths by transcript basename in one pass over a directory. */
export function indexSidecars(dir: string, names: readonly string[]): Map<string, string[]> {
	const byFile = new Map<string, string[]>();
	for (const name of names) {
		const base = transcriptOfSidecar(name);
		if (!base) continue;
		const siblings = byFile.get(base) ?? [];
		siblings.push(path.join(dir, name));
		byFile.set(base, siblings);
	}
	return byFile;
}
