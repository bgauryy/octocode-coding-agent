import { workspaceDb } from "../../../../storage/workspace-database.ts";
import { getItem, list } from "../../../backlog/reads.ts";
import { memoryStore } from "../../../memory/store.ts";
import type { Candidate } from "../../../history/fuse.ts";
import { oneLine } from "../../../history/recall-hits.ts";
import { type Collected, type DocSource, embedText, newest, type VectorDoc } from "../../../history/vectors/doc.ts";

const STATES = ["backlog", "todo", "ongoing", "done", "closed"] as const;

/** The memories visible in `cwd`'s workspace (its own, its repository's and global ones), each with its scope. */
export function memoryDocs(cwd: string): Collected {
	const docs = memoryStore(cwd)
		.list("all", 10_000)
		.map((memory): VectorDoc => {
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
		});
	return newest(docs);
}

/** The backlog items of `cwd`'s workspace, every state. */
export function backlogDocs(cwd: string): Collected {
	const { agent, workspace } = workspaceDb(cwd);
	const docs = list(agent.db, workspace.id, { states: STATES, limit: 10_000 }).items.map((item): VectorDoc => {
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
	});
	return newest(docs);
}

/** The record stores semantic recall embeds besides the history's: what the background embedding is given. */
export const RECORD_DOC_SOURCES: readonly DocSource[] = [
	{ store: "memory", collect: memoryDocs },
	{ store: "backlog", collect: backlogDocs },
];

/**
 * The candidates of `found` whose memory or backlog item still exists in `cwd`'s workspace. A vector outlives its record
 * until the next embedding pass prunes it, so a search checks before showing one; other stores' hits pass.
 */
export function liveRecords(cwd: string, found: readonly Candidate[]): Candidate[] {
	const notes = found.filter((candidate) => candidate.store === "memory");
	const have = new Set(
		notes.length === 0
			? []
			: [
					...memoryStore(cwd)
						.updatedAt(notes.map((candidate) => Number(candidate.id?.slice(1))))
						.keys(),
				],
	);
	const { agent, workspace } = workspaceDb(cwd);
	return found.filter((candidate) => {
		if (candidate.store === "memory") return have.has(Number(candidate.id?.slice(1)));
		if (candidate.store === "backlog")
			return candidate.id !== undefined && getItem(agent.db, workspace.id, candidate.id) !== undefined;
		return true;
	});
}
