import { raceWithAbortSignal } from "@octocodeai/octocode-common/abort";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { FeatureContext, UiMode } from "../../core/features/index.ts";
import { recordProblem } from "../../core/diagnostics-log.ts";
import { limiter } from "../shared/limiter.ts";
import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";
import { readBaseline, recordReported, snapshotReported } from "./qa-baseline.ts";
import type { QaRequest, QaReview, QaReviewer } from "./qa-gate.ts";
import { type QaFinding, recordUnavailable, reviewOwed, settleReview } from "./qa-owed.ts";
import { QA_PARALLEL } from "./qa-prefetch.ts";
import { completionRequest } from "./qa-run.ts";
import { QA_OWED_PREFIX } from "./receipts.ts";

/** What `done` records and replies while the review runs; as an owed note it also makes an interrupted review rerun. */
const RUNNING_NOTE = `${QA_OWED_PREFIX} the independent review runs in the background. A message follows only if it finds a problem; continue.`;

/** Whether a run in `mode` answers once and exits, so nothing it starts in the background could report. */
export const endsAfterReply = (mode: UiMode): boolean => mode === "print" || mode === "json";

/** Whether `done` waits for the verdict: an urgent fix is likely to ship at once, and a one-shot run ends too soon. */
export const reviewWaits = (item: Pick<Item, "priority">, mode: UiMode): boolean =>
	item.priority === 0 || endsAfterReply(mode);

interface Running {
	item: Item;
	stop: AbortController;
	/** The write of its verdict and the end of its marker, once the reviewer answered. */
	settling?: Promise<void>;
}

/** A review ready to start once the completion it judges is written. */
export interface PreparedReview {
	/** The note to record with the completion and show in the reply. */
	note: string;
	start(): Promise<void>;
}

/**
 * The reviews a live session runs beside its work. Each judges the files as they were at `done`; its verdict is recorded
 * on the item, and one that is not Ready also goes to `report`. The completion is written with its review owed, so a
 * review that never ends (the session quits, no reviewer starts) is rerun by a later reviewed `done`.
 */
export class BackgroundReviews {
	private readonly review: QaReviewer;
	private readonly report: (finding: QaFinding) => void;
	/** Whether a reviewer can start now: without one `done` must say that no review runs, not promise one. */
	readonly ready: (ctx: FeatureContext) => boolean;
	private readonly running = new Map<string, Running>();
	private readonly limited = limiter(QA_PARALLEL);
	private stopper = new AbortController();
	private rerunning = false;

	constructor(
		review: QaReviewer,
		report: (finding: QaFinding) => void,
		ready: (ctx: FeatureContext) => boolean = () => true,
	) {
		this.review = review;
		this.report = report;
		this.ready = ready;
	}

	/** Freezes the request and the working tree now, before the write: later notes and edits are not this completion's. */
	async prepare(backlog: Backlog, item: Item, completion: unknown, ctx: FeatureContext): Promise<PreparedReview> {
		const baseline = await readBaseline(ctx.cwd, item.ref);
		const reported = await snapshotReported(ctx.cwd);
		const request = completionRequest(backlog, item, completion, {
			...(baseline ? { baseline } : {}),
			...(reported ? { reported } : {}),
		});
		return {
			note: RUNNING_NOTE,
			start: async () => {
				const done = backlog.store.get(item.ref);
				// A retry that replayed an earlier completion owes nothing new.
				if (!done || done.state !== "done" || done.completions.at(-1)?.qa !== "owed") return;
				if (reported) await recordReported(ctx.cwd, item.ref, reported);
				await backlog.store.startReview(done);
				this.running.get(item.ref)?.stop.abort();
				const entry: Running = { item: done, stop: new AbortController() };
				this.running.set(item.ref, entry);
				this.detach(this.run(backlog, entry, request, ctx));
			},
		};
	}

	/** Reruns reviews owed from earlier, one pass at a time, after a reviewer proved it can start. */
	rerunOwed(backlog: Backlog, ctx: FeatureContext): void {
		if (this.rerunning) return;
		this.rerunning = true;
		const { signal } = this.stopper;
		this.detach(
			reviewOwed(backlog, this.review, ctx, (ref) => this.running.has(ref), signal)
				.then((settled) => {
					if (signal.aborted) return;
					for (const { finding } of settled) if (finding) this.report(finding);
				})
				.finally(() => (this.rerunning = false)),
			signal,
		);
	}

	/** Ends every review; each stays owed and is no longer marked as running. */
	async stop(backlog: () => Backlog): Promise<void> {
		this.stopper.abort();
		this.stopper = new AbortController();
		const entries = [...this.running.values()];
		this.running.clear();
		for (const entry of entries) entry.stop.abort();
		// A verdict being written lands before the database closes; `detach` logs a failure of it.
		await Promise.allSettled(entries.flatMap(({ settling }) => (settling ? [settling] : [])));
		const unsettled = entries.filter((entry) => !entry.settling);
		if (!unsettled.length) return;
		const { store } = backlog();
		for (const entry of unsettled) await store.endReview(entry.item);
	}

	private async run(backlog: Backlog, entry: Running, request: QaRequest, ctx: FeatureContext): Promise<void> {
		const { item, stop } = entry;
		let outcome: QaReview;
		try {
			outcome = await raceWithAbortSignal(
				this.limited(async () => {
					stop.signal.throwIfAborted();
					return this.review(request, ctx, stop.signal);
				}),
				stop.signal,
			);
		} catch (error) {
			outcome = { unavailable: `the review failed: ${errorMessage(error)}` };
		}
		// Stopped or replaced: whoever aborted it owns the item's marker now.
		if (stop.signal.aborted) return;
		entry.settling = this.settle(backlog, item, outcome, ctx);
		try {
			await entry.settling;
		} finally {
			if (this.running.get(item.ref) === entry) this.running.delete(item.ref);
		}
		if ("verdict" in outcome && !stop.signal.aborted) this.rerunOwed(backlog, ctx);
	}

	/** Records what the reviewer answered, reports a problem it found and ends the item's marker. */
	private async settle(backlog: Backlog, item: Item, outcome: QaReview, ctx: FeatureContext): Promise<void> {
		try {
			if ("unavailable" in outcome) return await recordUnavailable(backlog, item, outcome.unavailable);
			const { finding } = await settleReview(backlog, item, outcome, ctx.cwd);
			if (finding) this.report(finding);
		} finally {
			await backlog.store.endReview(item, "verdict" in outcome ? outcome.verdict.verdict : undefined);
		}
	}

	/** No caller waits for `work`: a failure is logged, and the review stays owed. */
	private detach(work: Promise<void>, signal?: AbortSignal): void {
		work.catch((error: unknown) => {
			if (!signal?.aborted) recordProblem("backlog-qa", `background review failed: ${errorMessage(error)}`);
		});
	}
}
