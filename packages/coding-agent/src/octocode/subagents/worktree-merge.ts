import { spawn } from "node:child_process";
import { gitQuiet } from "../../utils/git-run.ts";
import { heldChanges, mergeRef } from "../worktrees/merge.ts";
import { ID_PATTERN, REF_PREFIX, repoRoot } from "./worktree-base.ts";

/** The agent's saved ref, or undefined when none exists. */
async function savedRef(repo: string, agentId: string): Promise<string | undefined> {
	const ref = `${REF_PREFIX}${agentId}`;
	return (await gitQuiet(repo, ["rev-parse", "--verify", "--quiet", ref])) ? ref : undefined;
}

/**
 * Merges an isolated subagent's ref into the main tree with hooks disabled; on conflict aborts and lists the paths.
 * On success `ref` names the merged ref and `into` the branch, for whoever records the merge.
 */
export async function mergeAgent(
	cwd: string,
	agentId: string,
	signal?: AbortSignal,
): Promise<{ ok: boolean; text: string; ref?: string; into?: string }> {
	if (!ID_PATTERN.test(agentId)) return { ok: false, text: `Invalid agent id "${agentId}"` };
	const repo = repoRoot(cwd);
	const ref = await savedRef(repo, agentId);
	if (!ref) return { ok: false, text: `No isolated changes for ${agentId} (${REF_PREFIX}${agentId} does not exist).` };
	const oid = (await gitQuiet(repo, ["rev-parse", "--verify", ref]))?.trim();
	if (!oid) return { ok: false, text: `Could not read ${ref}.` };
	const merged = await mergeRef(repo, ref, signal);
	if (!merged.ok) return merged;
	// Delete only the commit that was merged: a ref moved meanwhile (a late save) keeps its newer work.
	if ((await gitQuiet(repo, ["update-ref", "-d", ref, oid])) === undefined)
		return {
			ok: true,
			ref,
			into: merged.into,
			text: `Merged ${ref} into ${merged.into} (warning: could not delete ${ref} — it moved or is locked; it is kept for review).`,
		};
	return { ok: true, ref, into: merged.into, text: `Merged ${ref} into ${merged.into}.` };
}

/** The saved ref of `agentId` and the files it changes since its merge base with HEAD; undefined when none is saved. */
export async function savedChanges(
	cwd: string,
	agentId: string,
): Promise<{ ref: string; files: string[] } | undefined> {
	if (!ID_PATTERN.test(agentId)) return undefined;
	const repo = repoRoot(cwd);
	const ref = await savedRef(repo, agentId);
	if (!ref) return undefined;
	const changed = (await gitQuiet(repo, ["diff", "--name-only", "--no-renames", `HEAD...${ref}`])) ?? "";
	return { ref, files: changed.split("\n").filter(Boolean) };
}

/** Reverse-applies `patch` with `--check`: whether the working tree of `repo` already holds every change it makes. */
function reverseApplies(repo: string, patch: string, zeroContext = false): Promise<boolean> {
	const args = ["-C", repo, "apply", "--reverse", ...(zeroContext ? ["--unidiff-zero"] : []), "--check", "-"];
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			stdio: ["pipe", "ignore", "ignore"],
		});
		child.once("error", reject);
		child.once("close", (code) => resolve(code === 0));
		// git may exit before reading the patch: the write error is that exit, which `close` reports.
		child.stdin.on("error", () => {});
		child.stdin.end(patch);
	});
}

/**
 * Whether every change of `agentId`'s saved ref since its merge base with HEAD is already in the working tree (applied
 * by hand while the tree had other edits): that diff reverse-applies cleanly. False when nothing is saved or it changes nothing.
 */
export async function changesInTree(cwd: string, agentId: string): Promise<boolean> {
	if (!ID_PATTERN.test(agentId)) return false;
	const repo = repoRoot(cwd);
	const ref = await savedRef(repo, agentId);
	if (!ref) return false;
	// No merge base (an unrelated history) or a failed diff: nothing to compare.
	const stdout = await gitQuiet(repo, ["diff", "--binary", `HEAD...${ref}`], {
		raw: true,
		maxBuffer: 256 * 1024 * 1024,
	});
	if (stdout && (await reverseApplies(repo, stdout))) return true;
	const zero = await gitQuiet(repo, ["diff", "-U0", "--binary", `HEAD...${ref}`], {
		raw: true,
		maxBuffer: 256 * 1024 * 1024,
	});
	return !!zero && reverseApplies(repo, zero, true);
}

/** Deletes the saved ref of `agentId` without merging it; the ref it deleted, or why there was none. */
export async function discardAgent(cwd: string, agentId: string): Promise<{ ok: boolean; text: string }> {
	if (!ID_PATTERN.test(agentId)) return { ok: false, text: `Invalid agent id "${agentId}"` };
	const repo = repoRoot(cwd);
	const ref = await savedRef(repo, agentId);
	if (!ref) return { ok: false, text: `No isolated changes for ${agentId} (${REF_PREFIX}${agentId} does not exist).` };
	if ((await gitQuiet(repo, ["update-ref", "-d", ref])) === undefined)
		return { ok: false, text: `Could not delete ${ref}; it is kept.` };
	return { ok: true, text: `Discarded ${ref}: its changes were not merged.` };
}

/**
 * Why the merge of `agentId`'s saved ref may not write its files: `reservation`'s refusal (another agent's lease, as
 * the file tool checks it) for each path the ref changes since its merge base with HEAD. Empty when nothing is held.
 */
export async function reservedChanges(
	cwd: string,
	agentId: string,
	reservation: (absolute: string, display: string) => string | undefined,
): Promise<string[]> {
	if (!ID_PATTERN.test(agentId)) return [];
	const repo = repoRoot(cwd);
	const ref = await savedRef(repo, agentId);
	return ref ? heldChanges(repo, ref, reservation) : [];
}

/** Agent ids of isolated results not merged yet; prunes refs already merged into HEAD or with no diff. */
export async function pendingRefs(cwd: string): Promise<string[]> {
	const out = (await gitQuiet(cwd, ["for-each-ref", "--format=%(refname)", REF_PREFIX])) ?? "";
	const candidates = [
		...new Set(
			out
				.split("\n")
				.filter(Boolean)
				.map((ref) => ref.slice(REF_PREFIX.length))
				// Nested names belong to other features (`snapshots/`, `qa-baseline/`), not to an agent's result.
				.filter((id) => !id.includes("/")),
		),
	];
	const kept: string[] = [];
	await Promise.all(
		candidates.map(async (id) => {
			const ref = `${REF_PREFIX}${id}`;
			const isAncestor = (await gitQuiet(cwd, ["merge-base", "--is-ancestor", ref, "HEAD"])) !== undefined;
			const emptyDiff = isAncestor || (await gitQuiet(cwd, ["diff", "--quiet", `HEAD...${ref}`])) !== undefined;
			if (emptyDiff) {
				await gitQuiet(cwd, ["update-ref", "-d", ref]);
				return;
			}
			kept.push(id);
		}),
	);
	return kept.sort();
}
