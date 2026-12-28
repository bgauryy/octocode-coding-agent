import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);
const run = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
	git("git", ["-C", cwd, ...args], { env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 });

/** The refs kept for an item: its tree at the claim, its tree at `done`, and the commit checked out at `done`. */
const REFS = ["baseline", "reported", "head"] as const;
const refName = (ref: string, kind: (typeof REFS)[number] = "baseline"): string => `refs/octocode/qa-${kind}/${ref}`;

/** The working tree as a completion reports it. */
export interface ReportedTree {
	tree: string;
	/** The commit checked out then: what the tree is compared with when the item has no claim baseline. */
	head?: string;
}

/** The trees that bound an item's own changes: as it was claimed, and as its completion reports it. */
export interface QaTrees {
	baseline?: string;
	reported?: ReportedTree;
}

/**
 * The working tree as a git tree object: every tracked and untracked, non-ignored file as it is now, whether staged or
 * not. It is built in a throwaway copy of the index, so the real index and working tree stay untouched. Undefined
 * outside a git checkout or when git fails: the caller then has no baseline, which it treats as "unknown".
 */
export async function snapshotTree(cwd: string): Promise<string | undefined> {
	let temp: string | undefined;
	try {
		const { stdout } = await run(cwd, ["rev-parse", "--git-path", "index"]);
		const index = path.resolve(cwd, stdout.trim());
		temp = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-qa-index-"));
		const copy = path.join(temp, "index");
		if (fs.existsSync(index)) fs.copyFileSync(index, copy);
		const env = { GIT_INDEX_FILE: copy };
		await run(cwd, ["add", "-A", "--", "."], env);
		return (await run(cwd, ["write-tree"], env)).stdout.trim() || undefined;
	} catch {
		return undefined;
	} finally {
		if (temp) fs.rmSync(temp, { recursive: true, force: true });
	}
}

/**
 * Records the working tree as item `ref`'s baseline when it has none yet (a re-claim after a send-back keeps the first
 * one, so the earlier work stays the item's). A ref keeps the tree from garbage collection. Never rejects.
 */
export async function recordBaseline(cwd: string, ref: string): Promise<void> {
	if ((await readBaseline(cwd, ref)) !== undefined) return;
	const tree = await snapshotTree(cwd);
	if (!tree) return;
	// Without a baseline the review judges the reported files against HEAD, the documented fallback.
	await keepRef(cwd, refName(ref), tree);
}

/** The tree recorded when item `ref` was claimed, or undefined when none was. */
export const readBaseline = (cwd: string, ref: string): Promise<string | undefined> => resolve(cwd, refName(ref));

/** The working tree and commit as they are now, or undefined outside a git checkout. */
export async function snapshotReported(cwd: string): Promise<ReportedTree | undefined> {
	const tree = await snapshotTree(cwd);
	if (!tree) return undefined;
	const head = await resolve(cwd, "HEAD");
	return { tree, ...(head ? { head } : {}) };
}

/** Keeps `reported` for item `ref` until its review settles, so an owed review judges the same files. Never rejects. */
export async function recordReported(cwd: string, ref: string, reported: ReportedTree): Promise<void> {
	await keepRef(cwd, refName(ref, "reported"), reported.tree);
	if (reported.head) await keepRef(cwd, refName(ref, "head"), reported.head);
}

/** The trees recorded for item `ref`; each is absent when none was recorded. */
export async function readTrees(cwd: string, ref: string): Promise<QaTrees> {
	const [baseline, tree, head] = await Promise.all(REFS.map((kind) => resolve(cwd, refName(ref, kind))));
	return {
		...(baseline ? { baseline } : {}),
		...(tree ? { reported: { tree, ...(head ? { head } : {}) } } : {}),
	};
}

async function keepRef(cwd: string, name: string, target: string): Promise<void> {
	try {
		await run(cwd, ["update-ref", name, target]);
	} catch {
		// A tree that cannot be kept is treated as one that was never recorded.
	}
}

async function resolve(cwd: string, name: string): Promise<string | undefined> {
	try {
		return (await run(cwd, ["rev-parse", "--verify", "--quiet", name])).stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Drops the trees kept for item `ref` once it ended and no review of it is owed. Never rejects. */
export async function dropTrees(cwd: string, ref: string): Promise<void> {
	for (const kind of REFS) {
		try {
			await run(cwd, ["update-ref", "-d", refName(ref, kind)]);
		} catch {
			// Nothing to drop.
		}
	}
}
