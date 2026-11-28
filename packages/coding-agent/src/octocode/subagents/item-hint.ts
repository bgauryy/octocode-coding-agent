import { type Backlog, openBacklog } from "../backlog/context.ts";
import { heldOngoingItems } from "../backlog/held.ts";
import { sharedPaths } from "./hand-item.ts";

/**
 * A line for the start reply of a task that names `paths` but no `item`, when an ongoing item this session holds
 * covers some of them: the child would work on it without the item's note, steps and report. Advisory: nothing is
 * refused, and an unreadable backlog says nothing.
 */
export function itemHint(ctx: Parameters<typeof openBacklog>[0], params: { paths?: string[]; item?: string }): string {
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
