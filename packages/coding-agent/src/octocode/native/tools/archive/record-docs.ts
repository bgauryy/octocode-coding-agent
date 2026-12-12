import { workspaceDb } from "../../../../storage/workspace-database.ts";
import type { Memory } from "../../../memory/record.ts";
import { isCandidate, isRetired } from "../../../memory/file/candidate-tags.ts";
import { type Item, parseRef } from "../../../backlog/item.ts";
import { list } from "../../../backlog/reads.ts";
import { memoryStore } from "../../../memory/store.ts";
import type { Candidate } from "../../../history/fuse.ts";
import { oneLine } from "../../../history/recall-hits.ts";
import {
	type Collected,
	type DocSource,
	embedText,
	MAX_DOCS,
	newest,
	type VectorDoc,
} from "../../../history/vectors/doc.ts";

const STATES = ["backlog", "todo", "ongoing", "done", "closed"] as const;

function memoryDoc(memory: Memory): VectorDoc {
	const id = `M${memory.id}`;
	const text = embedText(`${memory.title}. ${memory.body}`);
	return {
		store: "memory",
		key: `memory:${id}`,
		text,
		scope: memory.scope,
		time: memory.updatedAt,
		candidate: {
			store: "memory",
			key: `memory:${id}`,
			id,
			title: `${id} · memory ${memory.kind} (${memory.scope}) · similar meaning`,
			lines: [`  ${oneLine(memory.title)}`, `  ${oneLine(memory.body)}`],
			text: `${memory.title} ${memory.body}`,
			time: memory.updatedAt,
		},
	};
}
/** A capped pass must never prune notes it could not visit. */
function memoryDocs(cwd: string): Collected {
	return newest(
		memoryStore(cwd)
			.list("all", MAX_DOCS + 1)
			.map(memoryDoc),
	);
}

function backlogDoc(item: Item): VectorDoc {
	const text = embedText(`${item.title}. ${item.goal}`);
	return {
		store: "backlog",
		key: `backlog:${item.ref}`,
		text,
		time: item.updatedAt,
		candidate: {
			store: "backlog",
			key: `backlog:${item.ref}`,
			id: item.ref,
			title: `${item.ref} · backlog item (${item.closed ? "closed" : item.state}) · similar meaning`,
			lines: [`  ${oneLine(item.title)}`],
			text: `${item.title} ${item.goal}`,
			time: item.updatedAt,
		},
	};
}
function backlogDocs(cwd: string): Collected {
	const { agent, workspace } = workspaceDb(cwd);
	const items = list(agent.db, workspace.id, { states: STATES, sort: "updated", limit: MAX_DOCS + 1 }).items;
	return newest(items.map(backlogDoc));
}

/** The record stores semantic recall embeds besides the history's: what the background embedding is given. */
export const RECORD_DOC_SOURCES: readonly DocSource[] = [
	{ store: "memory", collect: memoryDocs },
	{ store: "backlog", collect: backlogDocs },
];

/**
 * A vector can outlive its text until the next background pass. Rebuild live metadata only for rows whose
 * embedded text still matches, keeping retired notes, pending candidates and superseded text out of recall.
 */
export function liveRecords(cwd: string, found: readonly Candidate[]): Candidate[] {
	const notes = found.filter((candidate) => candidate.store === "memory");
	const store = notes.length ? memoryStore(cwd) : undefined;
	const revisions = store?.updatedAt(notes.map((candidate) => Number(candidate.id?.slice(1))));
	const ids = found.flatMap((candidate) =>
		candidate.store === "backlog" && candidate.id && parseRef(candidate.id) !== undefined ? [candidate.id] : [],
	);
	const items = new Map<string, Item>();
	if (ids.length) {
		const { agent, workspace } = workspaceDb(cwd);
		for (const item of list(agent.db, workspace.id, { states: STATES, ids }).items) items.set(item.ref, item);
	}
	return found.flatMap((candidate) => {
		let current: VectorDoc;
		if (candidate.store === "memory") {
			const id = Number(candidate.id?.slice(1));
			const revision = revisions?.get(id);
			if (revision === undefined) return [];
			if (candidate.time === revision && candidate.key === `memory:M${id}`) return [candidate];
			const note = store?.get(id);
			if (!note || isCandidate(note) || isRetired(note)) return [];
			current = memoryDoc(note);
		} else if (candidate.store === "backlog") {
			const item = items.get(candidate.id ?? "");
			if (!item) return [];
			current = backlogDoc(item);
		} else return [candidate];
		if (current.key !== candidate.key || current.candidate.text !== candidate.text) return [];
		return [{ ...current.candidate, why: "similar meaning" as const }];
	});
}
