import { plural } from "@octocodeai/octocode-common/clip";
import { isBusy } from "../../../../../db/src/api.ts";
import type { FeatureContext, FeatureSetup } from "../../../core/features/index.ts";
import { sharedAgentDb } from "../../../storage/database.ts";
import { claimConsolidationWhenReady } from "../file/lease.ts";
import { askSmallModel, MEMORY_PASS_TYPE, type SmallModel } from "../file/passes.ts";
import type { MemoryFileRef } from "../../permission/memory-files.ts";
import type { MemoryStore } from "../store.ts";
import { applyDbOps } from "./apply.ts";
import { parseDbReply } from "./ops.ts";
import { archiveUnused, dbPassPrompt, isEmpty, select, shownOf } from "./select.ts";

/**
 * The consolidation pass over the notes database: due once a day per repository on the daily pass's lease, and on
 * demand from `/memory review`. The `small` model proposes bounded ops (`ops.ts`), code validates them against what it
 * showed and applies them in one transaction (`apply.ts`), so a reply that is not exactly what was asked changes nothing.
 */

const MAX_TOKENS = 2500;

interface DbPassDeps {
	api: Pick<FeatureSetup, "session" | "usage">;
	store: MemoryStore;
	env: NodeJS.ProcessEnv;
	small: SmallModel | undefined;
	timeoutMs: number;
	signal?: AbortSignal;
	now?: () => number;
}

export interface DbPassOutcome {
	/** Whether the pass was due and took its lease. */
	ran: boolean;
	/** What the user is told; undefined when nothing was worth saying. */
	text?: string;
	/** Why nothing changed: a failed call, a reply refused. */
	error?: string;
}

/** The lease's key: no file path can equal it. */
const leaseRef = (store: MemoryStore): MemoryFileRef => ({ scope: "workspace", path: `db:${store.repoKey}`, root: "" });

/** The line a session shows for a pass: how much changed and what waits for the user; none when neither. The record's `applied` names each note. */
function passLine(changed: number, queued: number): string | undefined {
	const parts = [
		changed > 0 ? `${plural(changed, "change")} to saved notes` : "",
		queued > 0 ? `${queued} more for you to approve in /memory` : "",
	].filter(Boolean);
	return parts.length > 0 ? `Memory tidied: ${parts.join(", ")}.` : undefined;
}

export async function consolidateDatabase(
	ctx: FeatureContext,
	deps: DbPassDeps,
	trigger: "start" | "end" | "review",
): Promise<DbPassOutcome> {
	const { store } = deps;
	const workspaceId = store.workspaceId;
	if (!workspaceId || !deps.small)
		return {
			ran: false,
			...(trigger === "review"
				? { text: "Memory database consolidation needs a small-purpose model and memory.reflection on." }
				: {}),
		};
	const now = deps.now?.() ?? Date.now();
	const claim = await claimConsolidationWhenReady(
		sharedAgentDb(deps.env),
		workspaceId,
		leaseRef(store),
		now,
		trigger === "review",
	);
	if (!claim.ok)
		return {
			ran: false,
			...(trigger === "review" ? { text: "Memory database consolidation is already running." } : {}),
		};
	let finished = false;
	const record = (entry: Record<string, unknown>, text: string | undefined) => {
		deps.api.session.appendEntry(MEMORY_PASS_TYPE, {
			pass: "db-consolidation",
			trigger,
			...entry,
			...(text ? { text } : {}),
		});
	};
	try {
		const archived = await store.whenReady(() => archiveUnused(store, now), deps.signal);
		const selection = select(store);
		if (isEmpty(selection)) {
			finished = true;
			if (archived.length === 0) return { ran: true, text: "Memory database: nothing to consolidate." };
			const text = `Memory database: ${archived.join("; ")}.`;
			record({ applied: archived }, passLine(archived.length, 0));
			return { ran: true, text };
		}
		const reply = await askSmallModel(deps.api, ctx, deps.small, {
			kind: "memory_db_consolidation",
			prompt: dbPassPrompt(selection, now),
			maxTokens: MAX_TOKENS,
			timeoutMs: deps.timeoutMs,
			...(deps.signal ? { signal: deps.signal } : {}),
		});
		const failed = (error: string, spent: boolean, model?: string): DbPassOutcome => {
			// A pass that applied something counts as the day's; a failed call or a reply with nothing usable is tried again at the next trigger.
			finished = spent;
			const text = `Memory database consolidation: ${error}; ${archived.length > 0 ? `${archived.join("; ")}; other notes unchanged` : "notes unchanged"}.`;
			if (!deps.signal?.aborted) record({ ...(model ? { model } : {}), error, applied: archived }, text);
			return { ran: true, error, text };
		};
		// A call the limiter shed is no failure: nothing is recorded or shown, and the next trigger asks again.
		if ("error" in reply && reply.shed)
			return {
				ran: true,
				...(trigger === "review"
					? { text: "Memory database consolidation was postponed: requests are rate limited." }
					: {}),
			};
		if ("error" in reply) return failed(`the model call failed (${reply.error})`, false);
		let ops;
		let refused: string[];
		try {
			({ ops, refused } = parseDbReply(reply.text, shownOf(selection)));
		} catch (problem) {
			// Nothing was applied, so the day's pass is not spent: the next trigger asks again.
			return failed(`the model's reply was refused (${(problem as Error).message})`, false, reply.model);
		}
		let result;
		try {
			result = await store.whenReady(() => applyDbOps(store, ops, now), deps.signal);
		} catch (problem) {
			if (isBusy(problem)) return failed(`the database was busy (${(problem as Error).message})`, false, reply.model);
			throw problem;
		}
		finished = true;
		result.skipped.unshift(...refused.map((problem) => `refused ${problem}`));
		const parts = [
			...archived,
			...result.applied,
			...(result.queued.length > 0
				? [`${plural(result.queued.length, "change")} to pinned or global notes queued for /memory review`]
				: []),
			...(result.skipped.length > 0 ? [`${result.skipped.length} skipped`] : []),
		];
		const text = parts.length > 0 ? `Memory database: ${parts.join("; ")}.` : "Memory database: no changes needed.";
		record(
			{ model: reply.model, applied: [...archived, ...result.applied], queued: result.queued, skipped: result.skipped },
			passLine(archived.length + result.applied.length, result.queued.length),
		);
		return { ran: true, text };
	} finally {
		await claim.releaseWhenReady(finished);
	}
}
