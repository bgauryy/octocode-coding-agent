import { recordAnchors } from "../../../../../../db/src/api.ts";
import { workspaceDb } from "../../../../storage/workspace-database.ts";
import { list } from "../../../backlog/reads.ts";
import type { Candidate } from "../../../history/fuse.ts";
import { oneLine, PER_STORE } from "../../../history/recall-hits.ts";
import { formatAnchorTags, newAnchorCheckBudget } from "../../../shared/anchors.ts";
import { memoryStore } from "../../../memory/store.ts";

/**
 * The backlog items and memories that match `keywords`, as ranked lists for the fusion with the archive stores. Both
 * read the workspace `cwd` belongs to and no other: backlog items are filed per workspace; a memory is visible in
 * its own scopes only (this workspace, this repository, global), as the `memory` tool reads them. `id` is what
 * `backlog get` (`B<n>`) or `memory get` (`M<n>`) resolves.
 */

export interface RecordLists {
	backlog: Candidate[];
	memory: Candidate[];
}

export function recordHits(cwd: string, keywords: string): RecordLists {
	const { agent, workspace } = workspaceDb(cwd);
	const found = list(agent.db, workspace.id, { query: keywords, limit: PER_STORE });
	const budget = newAnchorCheckBudget();
	const backlogAnchors = recordAnchors.byRecordIds(
		agent.db,
		workspace.id,
		"backlog",
		found.items.map((item) => item.ref),
	);
	const backlog = found.items.map((item): Candidate => {
		const where = found.snippets?.get(item.ref);
		const closed = item.closed ? "closed" : item.state;
		const tags = formatAnchorTags(backlogAnchors.get(item.ref) ?? [], cwd, budget);
		return {
			store: "backlog",
			key: `backlog:${item.ref}`,
			id: item.ref,
			title: `${item.ref} · backlog item (${closed}) · in ${where?.field ?? "its text"}${tags ? ` ${tags}` : ""}`,
			lines: [`  ${oneLine(item.title)}`, ...(where ? [`  ${oneLine(where.snippet)}`] : [])],
			text: `${item.title} ${item.goal}`,
			time: item.updatedAt,
		};
	});
	const memStore = memoryStore(cwd);
	const memHits = memStore.search(keywords, "all", PER_STORE);
	const memory = memHits.map((hit): Candidate => {
		const id = `M${hit.id}`;
		const tags = formatAnchorTags(hit.sources ?? [], cwd, budget);
		return {
			store: "memory",
			key: `memory:${id}`,
			id,
			title: `${id} · memory ${hit.kind} (${hit.scope}) · in title, keywords or body${tags ? ` ${tags}` : ""}`,
			lines: [`  ${oneLine(hit.title)}`, `  ${oneLine(hit.body)}`],
			text: `${hit.title} ${hit.body}`,
			time: hit.updatedAt,
		};
	});
	return { backlog, memory };
}
