import { type Backlog, openBacklog } from "../backlog/context.ts";
import { heldOngoingItems } from "../backlog/held.ts";
import { findItemIds } from "./task-items.ts";
import { sharedPaths } from "./hand-item.ts";

/**
 * A line for the start reply of a task that names `paths` but no `item`, when an ongoing item this session holds
 * covers some of them: the child would work on it without the item's note, steps and report. Advisory: nothing is
 * refused, and an unreadable backlog says nothing.
 */
export function itemHint(
	ctx: Parameters<typeof openBacklog>[0],
	params: { paths?: string[]; item?: string; task?: string },
): string {
	if (params.item && params.task) return otherItems(ctx, params.item, params.task);
	const paths = (params.paths ?? []).filter((entry) => entry.trim() !== "");
	if (params.item || paths.length === 0) return "";
	let backlog: Backlog;
	try {
		backlog = openBacklog(ctx, { isSubagent: false });
		for (const item of heldOngoingItems(backlog)) {
			const shared = sharedPaths({ paths }, item);
			if (shared.length)
				return `\n\nThis task's paths overlap ${item.ref} (${item.title}), which you hold and which is ongoing: ${shared.join(", ")}. Pass \`item: "${item.ref}"\` to track the work on it.`;
		}
	} catch {
		return "";
	}
	return "";
}

/** A task that names open items besides the one handed over: the child works on only that one's note and steps. */
function otherItems(ctx: Parameters<typeof openBacklog>[0], item: string, task: string): string {
	const given = item.trim().toUpperCase();
	try {
		const { store } = openBacklog(ctx, { isSubagent: false });
		const others = findItemIds(task)
			.map((id) => id.toUpperCase())
			.filter((id) => id !== given)
			.filter((id) => {
				const found = store.get(id);
				return found && !found.closed && found.state !== "done";
			});
		if (others.length === 0) return "";
		return `\n\nWarning: task also names open item${others.length > 1 ? "s" : ""} ${others.join(", ")}, which \`item: "${given}"\` does not hand over; use \`sendMessage\` \`item\` or one child per item.`;
	} catch {
		return "";
	}
}
