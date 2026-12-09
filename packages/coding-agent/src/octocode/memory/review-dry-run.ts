import type { CommandContext } from "../../core/features/index.ts";
import { say } from "../shared/commands.ts";
import { neverInjected, unusedNotes } from "./db-pass/select.ts";
import { type Memory, type MemoryStore, memoryAge, memoryLine } from "./store.ts";

/**
 * `/memory review --dry-run`: what consolidation would archive as unused, and which notes were never injected after 14
 * days (candidates for a person to review). Nothing is changed and no model is called.
 */
export function reviewDryRun(ctx: CommandContext, store: MemoryStore): void {
	const now = Date.now();
	const unused = unusedNotes(store, now);
	const unusedIds = new Set(unused.map((memory) => memory.id));
	const never = neverInjected(store, now).filter((memory) => !unusedIds.has(memory.id));
	if (unused.length + never.length === 0)
		return say(ctx, "Dry run: no memory would be archived. Nothing was changed.", "info");
	const lines = (memories: Memory[]) =>
		memories.map((memory) => `  ${memoryLine(memory, 80)} (updated ${memoryAge(memory, now)} ago)`);
	say(
		ctx,
		[
			"Dry run (nothing was changed):",
			...(unused.length > 0 ? ["Consolidation would archive these unused agent notes:", ...lines(unused)] : []),
			...(never.length > 0
				? ["Never injected after 14 days (archive candidates; review them yourself):", ...lines(never)]
				: []),
			"Run /memory review to consolidate; the model's own merge proposals are not previewed.",
		].join("\n"),
		"info",
	);
}
