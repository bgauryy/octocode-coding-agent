import { Value } from "typebox/value";
import { EntityFieldsSchema, type EntityInput, type BacklogRef } from "@octocodeai/octocode-contracts/backlogs";
import type { State } from "@octocodeai/octocode-contracts/snapshot";
import { type Db, backlog } from "../../../../db/src/api.ts";
import { entityInput } from "./entities.ts";
import { checkHierarchy, checkWaitingCycle, openTasksRefusal } from "./hierarchy.ts";
import { type Actor, type Item, BacklogError, refuseSecrets } from "./item.ts";
import { getItem } from "./reads.ts";

/** Why a file path is not repository-relative, naming it, or undefined when it is. */
function pathRefusal(path: string): string | undefined {
	if (!path.trim()) return "an empty file path is not a path";
	if (/^(?:[\\/]|[a-z]:)/i.test(path)) return `\`${path}\` is absolute`;
	if (path.split(/[\\/]/).includes("..")) return `\`${path}\` is outside the repository`;
	return undefined;
}

/** Validates an input's entity fields (version, links, completions and their files) before anything is stored. */
export function validateEntityInput(input: EntityInput): void {
	if (input.version !== undefined && (!Number.isInteger(input.version) || input.version < 1))
		throw new BacklogError("version must be a positive integer: the version get shows for the item.");
	const fields = entityInput(input);
	if (!Value.Check(EntityFieldsSchema, fields)) {
		const first = Value.Errors(EntityFieldsSchema, fields)[0];
		throw new BacklogError(
			`Invalid backlog entity fields${first ? ` at ${first.instancePath || "/"}: ${first.message}` : ""}.`,
		);
	}
	if (input.completion && !input.completion.operationKey.trim())
		throw new BacklogError("Completion needs an operationKey.");
	refuseSecrets({
		links: input.links === undefined ? undefined : JSON.stringify(input.links),
		completion: input.completion === undefined ? undefined : JSON.stringify(input.completion),
	});
	for (const link of input.links ?? []) {
		if (link.target.resource === "external") {
			const url = new URL(link.target.url);
			if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
				throw new BacklogError("External links need an HTTP(S) URL without credentials.");
		}
	}
	const refused = [
		...(input.completion?.files ?? []),
		...(input.links ?? []).flatMap((l) => (l.target.resource === "files" ? [l.target] : [])),
	].flatMap((file) => {
		const why = pathRefusal(file.path);
		return why ? [why] : [];
	});
	if (refused.length) throw new BacklogError(`${refused.join("; ")}; give a repository-relative path.`);
}

/**
 * The parent and type an input changes, checked against the depth rules; the caller writes them with the item's own
 * update, so one write leaves one audit row. Unchanged ones are left out.
 */
export function entityColumns(db: Db, repo: string, before: Item, input: EntityInput): backlog.EntityColumns {
	checkHierarchy(db, repo, before, input);
	const columns: backlog.EntityColumns = {};
	if (input.parentId !== undefined && input.parentId !== (before.parentId ?? null)) {
		const parent = input.parentId === null ? undefined : getItem(db, repo, input.parentId);
		if (input.parentId !== null && !parent) throw new BacklogError("Parent does not exist in this repository.");
		if (parent?.state === "done") throw new BacklogError("Reopen the parent before adding children.");
		columns.parent = { rowId: parent?.rowId ?? null };
	}
	if (input.type !== undefined && input.type !== before.type) columns.type = input.type;
	return columns;
}

/** Writes an item's dependencies and links (after `entityColumns`), then checks the board for cycles and blocked work. */
export function applyEntities(
	db: Db,
	repo: string,
	before: Item,
	input: EntityInput & { state?: State },
	actor: Actor,
	at: number,
): void {
	if (input.dependsOn !== undefined) {
		const refs = input.dependsOn.map((value): BacklogRef => {
			const ref = typeof value === "string" ? { resource: "backlogs" as const, repositoryKey: repo, id: value } : value;
			const target = ref.repositoryKey === repo ? getItem(db, repo, ref.id) : undefined;
			if (!target) throw new BacklogError("Dependencies must exist in the same repository.");
			return { resource: "backlogs", repositoryKey: repo, id: target.ref };
		});
		backlog.clearLinks(db, before.rowId, true);
		for (const ref of refs) backlog.addLink(db, before.rowId, "depends_on", JSON.stringify(ref));
	}
	if (input.links !== undefined) {
		backlog.clearLinks(db, before.rowId, false);
		for (const link of input.links) backlog.addLink(db, before.rowId, link.relation, JSON.stringify(link.target));
	}
	// A note, result or field edit cannot introduce an edge: only graph writes scan the board.
	if (input.dependsOn !== undefined || input.parentId !== undefined) checkWaitingCycle(db, repo);
	const current = getItem(db, repo, before.ref)!;
	const closing = current.state === "done" && (before.state !== "done" || input.completion !== undefined);
	const completing = closing && !current.closed;
	const starting = input.state === "ongoing" && (before.state !== "ongoing" || before.assignee !== current.assignee);
	if (["ongoing", "done"].includes(current.state) && (completing || starting || input.dependsOn !== undefined)) {
		const unresolved = backlog.openPrerequisites(db, repo, current.seq);
		const addedPrerequisite = unresolved.some((ref) => !before.dependsOn.some((old) => old.id === ref));
		if (unresolved.length && (completing || starting || addedPrerequisite))
			throw new BacklogError(`Blocked by ${unresolved.join(", ")}.`);
	}
	if (closing && backlog.openDescendants(db, repo, [current.rowId]).get(current.rowId)?.length)
		throw new BacklogError("Finish child items before completing their parent.");
	const openTasks =
		current.state === "done" && before.state !== "done" ? openTasksRefusal(db, repo, current) : undefined;
	if (openTasks) throw new BacklogError(openTasks);
	if (input.completion && current.state === "done") {
		// On a done item a completion corrects the latest one: `replaces` defaults to it and may only name it.
		const latest = before.completions.at(-1)?.id;
		const c =
			before.state === "done" && input.completion.replaces === undefined && latest !== undefined
				? { ...input.completion, replaces: latest }
				: input.completion;
		if (!c.summary.trim() || !c.verification.summary.trim())
			throw new BacklogError("Completion needs a summary and verification explanation.");
		// `not_stated` names a check without a result ("ran yarn test"): recorded as that, never as passed. A failure or a
		// skip keeps the item open.
		if (actor.kind !== "human" && !["passed", "not_applicable", "not_stated"].includes(c.verification.status))
			throw new BacklogError(
				`An agent closes an item only with a check that passed, ran or does not apply, not ${c.verification.status}: keep ${before.ref} ongoing, add a note saying what failed, and close it after a passing check.`,
			);
		// A correction belongs to the session that completed the item, or to the user: another session's done would
		// replace a reviewed record without a review.
		const completedBy = before.completions.at(-1)?.actor;
		if (before.state === "done" && actor.kind !== "human" && completedBy !== undefined && completedBy !== actor.id)
			throw new BacklogError(
				`${before.ref} is done, completed by another session: add a note with what you found, or ask the user to reopen it.`,
			);
		if (before.state === "done" && c.replaces !== latest)
			throw new BacklogError(
				`${before.ref} is done: a correction replaces the latest completion, ${latest}; omit completion.replaces or set it to ${latest}, with a new operationKey.`,
			);
		if (c.replaces !== undefined && !before.completions.some((old) => old.id === c.replaces))
			throw new BacklogError("Completion to replace does not exist.");
		backlog.addCompletion(
			db,
			before.rowId,
			c.operationKey,
			JSON.stringify({ ...c, actor: actor.id, at, version: current.version, goal: current.goal }),
		);
	}
}
