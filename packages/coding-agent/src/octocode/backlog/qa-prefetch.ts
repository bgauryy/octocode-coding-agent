import type { FeatureContext } from "../../core/features/index.ts";
import { limiter } from "../shared/limiter.ts";
import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";
import type { QaMode, QaReview, QaReviewer } from "./qa-gate.ts";
import { qaDecision, requestReview } from "./qa-run.ts";
import { citeReceipt } from "./receipt-citation.ts";
import { completionInput } from "./tool-arguments.ts";

/** How many reviews of one session run at once: each is a child on the small tier, so the limit bounds cost and provider load. */
export const QA_PARALLEL = 3;

export interface StartedReviews {
	/** Per entry: its review under way, or undefined when the entry needs none. */
	started: (Promise<QaReview | undefined> | undefined)[];
	/** Stops every review that has not finished: the batch is over. */
	stop(): void;
}

/**
 * Starts the reviews a batch of `done` entries waits for (`waits`), a few at a time, so the batch's serial writes find
 * them ready. A review never writes: the entries' checks, hooks and writes stay in their order. An entry whose completion
 * or receipt cannot be read gets none here; the write path reports it on its own row.
 */
export function startReviews(
	backlog: Backlog,
	entries: readonly { id?: unknown; completion?: unknown }[],
	mode: QaMode,
	review: QaReviewer,
	ctx: FeatureContext,
	signal: AbortSignal | undefined,
	waits: (item: Item) => boolean,
): StartedReviews {
	const stopper = new AbortController();
	const joined = signal ? AbortSignal.any([signal, stopper.signal]) : stopper.signal;
	const limited = limiter(QA_PARALLEL);
	const started = entries.map((entry) => {
		const item = typeof entry.id === "string" ? backlog.store.get(entry.id) : undefined;
		if (!item || item.state === "done" || !waits(item)) return undefined;
		let completion: unknown;
		try {
			if (!qaDecision(item, entry.completion, mode).review) return undefined;
			completion = citeReceipt(completionInput(entry.completion), backlog.entries?.() ?? []).completion;
		} catch {
			// The entry's own write refuses it, with the reason.
			return undefined;
		}
		const run = limited(async () => {
			joined.throwIfAborted();
			return requestReview(backlog, item, completion, mode, review, ctx, joined);
		});
		// The write path awaits it; one that is never reached (the batch ended first) must not surface as unhandled.
		run.catch(() => undefined);
		return run;
	});
	return { started, stop: () => stopper.abort() };
}
