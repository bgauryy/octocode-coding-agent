import { renderPrompt } from "../../core/prompt-template.ts";
import type { Item } from "./store.ts";
import { plural } from "../shared/text.ts";

export interface BacklogToolDetails {
	item?: Item;
	/** list: items shown and matched. */
	shown?: number;
	total?: number;
}

/** The operations that change one item. */
const CHANGES = ["claim", "note", "done", "close", "edit"];

/** The `⎿` line: `B12 → done · Title`, `Added B3 · todo · Title`, `3 items`. */
export function backlogSummary(op: unknown, details: BacklogToolDetails, text: string): string {
	const item = details.item;
	if (op === "list" && details.total !== undefined)
		return details.total === 0
			? "No items"
			: details.total > (details.shown ?? 0)
				? `${details.shown} of ${plural(details.total, "item")}`
				: plural(details.total, "item");
	if (item && op === "add") return `Added ${item.ref} · ${item.state} · ${item.title}`;
	if (item && CHANGES.includes(op as string))
		return `${item.ref} → ${item.closed ? "closed" : item.state} · ${item.title}`;
	if (item) return `${item.ref} · ${item.state} · ${item.title}`;
	return text.split("\n", 1)[0] ?? "";
}

/**
 * What the model reads about `backlog`: the description says what it is, `op` owns the operations, the guidelines only
 * when to use it. The write rules (who may change what) live in `writes.ts`; the tool checks the shape of a call. A
 * child's `op` names only get, note and step. Only a coordinator can use backlogPlan.
 */
export function backlogPrompt(subagent: boolean): {
	promptSnippet: string;
	description: string;
	ops: string;
	promptGuidelines: string[];
} {
	return {
		promptSnippet: renderPrompt("tools/backlog/snippet.md"),
		description: subagent ? "Read and update your item." : "Get by id. Add/list in backlogPlan.",
		ops: subagent ? "get: read; note: progress; step: finish a step" : "step/done: finish; close: unneeded",
		promptGuidelines: renderPrompt("tools/backlog/guidelines.md", { subagent }).split("\n"),
	};
}

/**
 * What the model reads about `backlogPlan`: planning and triage, which a session does far less often than it works an
 * item. The description names the operations and the shape of an entry, because a deferred declaration
 * (`permission/native-deferral.ts`) carries it without the schema.
 */
export function backlogPlanPrompt(): {
	promptSnippet: string;
	description: string;
	ops: string;
} {
	return {
		promptSnippet: renderPrompt("tools/backlog-plan/snippet.md"),
		description:
			'add/edit use items: [{title, goal, why, parentId?, steps?}] or [{id, priority: "p0"-"p3"}]. list/stat filters (states, query, underEpic, touchingPaths, ofType) go top-level, never in items. Item work: backlog.',
		ops: "add: propose; list: follow Next; stat: counts",
	};
}
