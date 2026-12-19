import {
	type BacklogRef,
	type Completion,
	type EntityInput,
	type WorkLink,
} from "@octocodeai/octocode-contracts/backlogs";
import type { State } from "@octocodeai/octocode-contracts/snapshot";
import { type Db, backlog } from "../../../../db/src/api.ts";
import { refText, type toItem } from "./row.ts";
import type { Item } from "./item.ts";

/** Fields owned by the item store rather than the shared entity contract. Unknown keys remain for validation. */
const ITEM_FIELDS = new Set([
	"note",
	"title",
	"goal",
	"paths",
	"why",
	"evidence",
	"plan",
	"state",
	"priority",
	"tags",
	"from",
	"createdBy",
	"sourceSession",
	"force",
	"close",
	"size",
]);

export function entityInput(input: EntityInput): EntityInput {
	return Object.fromEntries(Object.entries(input).filter(([key]) => !ITEM_FIELDS.has(key)));
}

function parseJsonOr<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

/** Fetch the entity data for an entire page in one statement, preserving each relation's stored order. */
export function enrichItems(db: Db, repo: string, bases: ReturnType<typeof toItem<State>>[]): Item[] {
	if (!bases.length) return [];
	const rows = backlog.entityRows(
		db,
		repo,
		bases.map((base) => base.rowId),
	);
	const byId = new Map(rows.map((row) => [row.id, row]));
	return bases.map((base) => {
		const row = byId.get(base.rowId);
		if (!row) throw new Error(`Backlog item ${base.ref} disappeared while reading its entities.`);
		const rawLinks = parseJsonOr<unknown[]>(row.links, []);
		const links = Array.isArray(rawLinks)
			? rawLinks.filter(
					(entry): entry is { relation: string; target: string } =>
						typeof entry === "object" &&
						entry !== null &&
						typeof (entry as { relation?: unknown }).relation === "string" &&
						typeof (entry as { target?: unknown }).target === "string",
				)
			: [];
		const rawCompletions = parseJsonOr<unknown[]>(row.completions, []);
		const completions = Array.isArray(rawCompletions)
			? rawCompletions.filter(
					(entry): entry is { id: number; payload: string } =>
						typeof entry === "object" &&
						entry !== null &&
						typeof (entry as { id?: unknown }).id === "number" &&
						typeof (entry as { payload?: unknown }).payload === "string",
				)
			: [];
		return {
			...base,
			type: row.type,
			...(row.parent_seq === null ? {} : { parentId: refText(row.parent_seq) }),
			dependsOn: links
				.filter((link) => link.relation === "depends_on")
				.flatMap((link) => {
					const parsed = parseJsonOr<BacklogRef | undefined>(link.target, undefined);
					return parsed && typeof parsed === "object" && typeof parsed.id === "string" ? [parsed] : [];
				}),
			links: links
				.filter((link) => link.relation !== "depends_on")
				.flatMap((link) => {
					const target = parseJsonOr<WorkLink["target"] | undefined>(link.target, undefined);
					return target !== undefined ? [{ relation: link.relation, target } as WorkLink] : [];
				}),
			completions: completions.flatMap((entry) => {
				const payload = parseJsonOr<Record<string, unknown> | undefined>(entry.payload, undefined);
				return payload && typeof payload === "object" && !Array.isArray(payload)
					? [{ ...payload, id: entry.id } as Completion]
					: [];
			}),
		};
	});
}
