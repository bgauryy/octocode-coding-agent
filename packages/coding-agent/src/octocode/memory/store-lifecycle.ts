import { storedText } from "@octocodeai/octocode-common/sanitize";
import { type AgentDb, memories } from "../../../../db/src/api.ts";
import { noMemory } from "./errors.ts";
import { CANDIDATE_TAG, isRetired, RETIRED_NOTE, RETIRED_TAG, retiredNote } from "./file/candidate-tags.ts";
import { type Memory, refuseMemorySecrets } from "./record.ts";

type Db = AgentDb["db"];

export function retireMemory(
	db: Db,
	read: (id: number) => Memory | undefined,
	id: number,
	why: string,
	now: number,
): Memory {
	const current = read(id);
	if (!current) throw noMemory(id);
	if (isRetired(current)) return current;
	const reason = storedText(why.replace(/\s+/g, " "));
	refuseMemorySecrets({ body: reason });
	memories.retag(db, id, {
		keywords: `${current.keywords} ${RETIRED_TAG}`.trim(),
		body: `${current.body}${retiredNote(reason, now)}`,
		now: Math.max(now, current.updatedAt + 1),
	});
	return read(id)!;
}

export function restoreMemory(db: Db, read: (id: number) => Memory | undefined, id: number, now: number): Memory {
	const current = read(id);
	if (!current) throw noMemory(id);
	if (!isRetired(current)) return current;
	memories.retag(db, id, {
		keywords: current.keywords
			.split(/\s+/)
			.filter((tag) => tag !== RETIRED_TAG)
			.join(" "),
		body: current.body.replace(RETIRED_NOTE, ""),
		now: Math.max(now, current.updatedAt + 1),
	});
	return read(id)!;
}

export function promoteMemory(
	db: Db,
	read: (id: number) => Memory | undefined,
	id: number,
	evidence: string,
	now: number,
): Memory {
	const current = read(id);
	if (!current) throw noMemory(id);
	const proof = storedText(evidence);
	refuseMemorySecrets({ body: proof });
	memories.retag(db, id, {
		keywords: current.keywords
			.split(/\s+/)
			.filter((tag) => tag !== CANDIDATE_TAG)
			.join(" "),
		body: `${current.body}\n\nPromoted: ${proof}`.trim(),
		now: Math.max(now, current.updatedAt + 1),
	});
	return read(id)!;
}
