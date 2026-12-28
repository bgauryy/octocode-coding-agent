import { clip, oneLine } from "../shared/text.ts";
import type { BacklogStore } from "./store.ts";
import { completionInput } from "./tool-arguments.ts";

/** Epic progress line appended to the done reply when the item belongs to an epic. */
export interface EpicProgress {
	epic: string;
	done: number;
	total: number;
}

/** How far the epic of item `ref` is, or undefined when it has none. */
export function epicProgress(store: Pick<BacklogStore, "get" | "list">, ref: string): EpicProgress | undefined {
	const epic = store.get(ref)?.parentId;
	if (!epic) return undefined;
	const siblings = store.list({ parentId: epic }).items;
	return { epic, done: siblings.filter((item) => item.state === "done").length, total: siblings.length };
}

/**
 * What a finished `done` tells its holder and the user beyond the item's new state: the completion summary, how it was
 * verified, and the QA outcome: the review's note, or the reason none ran. When the item belongs to an epic, a
 * progress line shows how many siblings are done.
 */
export function doneReply(completion: unknown, qa: string, epic?: EpicProgress): string {
	const { summary, verification } = completionInput(completion);
	// The holder usually opens the check with its status (`passed: ran ...`): say it once.
	const check = oneLine(verification.summary);
	const stated = /^(?:passed|failed|not[ _]run|n\/a|not[ _]applicable)\b/i.test(check);
	const lines = [
		`Summary: ${clip(oneLine(summary), 300)}`,
		`Verification: ${clip(stated ? check : `${verification.status}: ${check}`, 200)}`,
		qa,
	];
	if (epic) {
		const bar = epic.done === epic.total ? "epic complete" : `${epic.done} of ${epic.total} done`;
		lines.push(`Epic ${epic.epic}: ${bar}`);
		lines.push(
			epic.done === epic.total
				? `Next: every item of ${epic.epic} is done; finish the epic with backlog done.`
				: `Next: ${epic.total - epic.done} item${epic.total - epic.done === 1 ? "" : "s"} of ${epic.epic} still open; claim the next ready one.`,
		);
	}
	return lines.join("\n");
}
