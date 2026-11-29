import { cutText } from "@octocodeai/octocode-common/text";
import type { Item } from "./item.ts";
import type { BacklogStore } from "./store.ts";

/** What a reviewer reads of the item, as text: it has no backlog tool, so everything it may weigh comes in the request. */
export interface QaItemContext {
	plan: string;
	evidence: string;
	links: string;
	paths: string;
	/** The newest notes, oldest first. */
	notes: string;
	/** The plans of the items this one links or depends on, so a completion citing them can be checked. */
	cited: string;
}

const PLAN_CHARS = 2000;
const EVIDENCE_ENTRIES = 10;
const EVIDENCE_CHARS = 120;
const LIST_ENTRIES = 20;
const NOTE_ENTRIES = 5;
const NOTE_CHARS = 400;
const CITED_ENTRIES = 3;
const CITED_CHARS = 700;
/** The most context text one request carries, in UTF-8 bytes; each section keeps its own share. */
export const QA_CONTEXT_BYTES = 8 * 1024;

const clip = (text: string, chars: number): string => cutText(text.trim(), chars, { chars: true });
const lines = (entries: readonly string[]): string => entries.map((entry) => `- ${entry}`).join("\n");

function linkText(link: Item["links"][number]): string {
	const { target } = link;
	switch (target.resource) {
		case "backlogs":
			return `${link.relation}: ${target.id}`;
		case "files":
			return `${link.relation}: ${target.path}`;
		case "external":
			return `${link.relation}: ${target.url}`;
		default:
			return `${link.relation}: ${target.resource} ${target.id}`;
	}
}

/** The refs of this repository's items an item names through its links and prerequisites, without repeats. */
function citedRefs(item: Item, repo: string): string[] {
	const refs = [...item.links.map((link) => link.target), ...item.dependsOn].flatMap((target) =>
		target.resource === "backlogs" && target.repositoryKey === repo ? [target.id] : [],
	);
	return [...new Set(refs)].filter((ref) => ref !== item.ref);
}

/** The newest lines (the text is oldest first) that fit `bytes`: whole lines are dropped from the front, never the newest. */
function newestWithin(text: string, bytes: number): string {
	const kept = text.split("\n");
	while (kept.length > 1 && Buffer.byteLength(kept.join("\n")) > bytes) kept.shift();
	return cutText(kept.join("\n"), bytes);
}

/** The first whole entries of `text` (split on `separator`) that fit `bytes`; an entry is dropped, never cut. A single entry larger than the share is cut. */
function firstWithin(text: string, bytes: number, separator = "\n"): string {
	const kept = text.split(separator);
	while (kept.length > 1 && Buffer.byteLength(kept.join(separator)) > bytes) kept.pop();
	return cutText(kept.join(separator), bytes);
}

/** Each section's own share of the total, in UTF-8 bytes, so a long section never empties another. Shares add up to `QA_CONTEXT_BYTES`. */
const SHARE = { plan: 2048, notes: 2048, cited: 2304, evidence: 1280, links: 256, paths: 256 } as const;

/** Cuts each section to its byte share, keeping whole entries, so a long or multibyte item never makes the prompt unbounded and cited plans always keep room. */
function withinBudget(context: QaItemContext): QaItemContext {
	return {
		plan: cutText(context.plan, SHARE.plan),
		evidence: firstWithin(context.evidence, SHARE.evidence),
		links: firstWithin(context.links, SHARE.links),
		paths: firstWithin(context.paths, SHARE.paths, ", "),
		notes: newestWithin(context.notes, SHARE.notes),
		cited: firstWithin(context.cited, SHARE.cited),
	};
}

/** The item's plan, evidence, links, paths, its last few notes and the plans of items it cites, each bounded. Item text is already redacted when stored. */
export function qaItemContext(store: Pick<BacklogStore, "get" | "notes" | "repo">, item: Item): QaItemContext {
	const notes = store
		.notes(item, NOTE_ENTRIES, 0, "note")
		.map((note) => `${note.author}: ${clip(note.text.replace(/\s+/g, " "), NOTE_CHARS)}`);
	const cited = citedRefs(item, store.repo)
		.slice(0, CITED_ENTRIES)
		.flatMap((ref) => {
			const other = store.get(ref);
			return other?.plan.trim()
				? [`${other.ref} (${clip(other.title, 120)}): ${clip(other.plan.replace(/\s+/g, " "), CITED_CHARS)}`]
				: [];
		});
	return withinBudget({
		plan: clip(item.plan, PLAN_CHARS),
		evidence: lines(item.evidence.slice(0, EVIDENCE_ENTRIES).map((entry) => clip(entry, EVIDENCE_CHARS))),
		links: lines(item.links.slice(0, LIST_ENTRIES).map(linkText)),
		paths: item.paths.slice(0, LIST_ENTRIES).join(", "),
		notes: lines(notes),
		cited: lines(cited),
	});
}
