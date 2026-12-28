import crypto from "node:crypto";
import fs from "node:fs";
import type { FeatureSetup } from "../../core/features/index.ts";
import { claimSuffix } from "../shared/claims.ts";
import { onSecond } from "../shared/clock.ts";
import { archiveStaleClaim, rewriteClaim } from "./handoff/claim-file.ts";
import { markSuperseded } from "./handoff/supersede.ts";
import { wakeGateOf } from "../wake/gate.ts";
import { CLAIM_MARKER, claims, type Report, savePendingReport } from "./handoff/pending.ts";
import { type ReceiptSession, ReportReceipts } from "./handoff/receipts.ts";
import { sessionPhaseOf } from "../shared/session-phase.ts";
import { noticeText, noticeWanted } from "./handoff/notice.ts";
import { PendingReports, publishWaking } from "./handoff/waking.ts";
import { sendAgentReport } from "./handoff/wake.ts";
import { buildWaveDigest, WAVE_DIGEST_THRESHOLD } from "./wave-digest.ts";

export { noticeText };

/**
 * Handoff between a subagent and the session that started it: the scratch folder it leaves files in, and the delivery
 * of its background report to the parent.
 */

type Hold = (queued: readonly string[]) => ReadonlySet<string>;

/** Custom message type of the short mid-turn notice that a background report is on its way (never the report). */
export const NOTICE_TYPE = "octocode-agent-notice";

/** Rejected sends are retried 3 times quickly (1 s, 2 s, 4 s), then 3 times slowly, so a long outage heals without a restart. */
const FAST_RETRIES = 3;
const SLOW_RETRIES = 3;
const SLOW_RETRY_MS = 30_000;

/**
 * Delivers background reports. Sibling reports of one step share a single wake; batches larger than
 * `WAVE_DIGEST_THRESHOLD` collapse into one `< 12 KiB` wave digest. Delivery is at-least-once: recovery claims remain
 * until `ReportReceipts` observes the parent session's recorded `reportId`s.
 */
export class ReportQueue {
	private queued: Report[] = [];
	private timer: NodeJS.Timeout | undefined;
	private readonly pending = new PendingReports(() => this.publishWaking());
	private readonly retries = new Map<string, { attempts: number; timer?: NodeJS.Timeout; told?: boolean }>();
	/** Says something to the person watching, when one is. */
	private warn: (text: string) => void = () => undefined;
	private session: ReceiptSession | undefined;
	private receipts = new ReportReceipts();
	/** Whether the parent is between turns; reports finishing while it is not also get a short steering notice. */
	private idle: () => boolean = () => true;
	/** Rewrites a sent report that still waits unread in the session's queue. */
	private replaceQueued: (details: object, content: string) => boolean = () => false;
	/** The `details` object of each report's latest send: what identifies it in the session's queue. */
	private readonly sent = new WeakMap<Report, object>();
	/** The reports of each wave digest by its `details` object: what a rebuild of the digest reads. */
	private readonly waves = new WeakMap<object, readonly Report[]>();
	/** Reports whose notice was sent. */
	private readonly noticed = new Set<string>();
	/** Notices waiting for the parent's next step (`stepEnded`). */
	private noticesWaiting = new Set<string>();
	private stopClock: (() => void) | undefined;
	/** The pending folder of the Octocode session this queue serves: where a report that could not be sent is saved. */
	pendingDir: string | undefined;

	private readonly api: FeatureSetup;
	private readonly hold: Hold | undefined;
	/** The backlog item of each child by id: what a report wakes the parent about. */
	private readonly items: ReadonlyMap<string, string> | undefined;
	/**
	 * `hold`: the children (of the queued reports' child ids) whose reports wait for a sibling's report
	 * (`report-groups.ts`). Without it, or when it throws, every report goes out at the end of its tick.
	 */
	constructor(api: FeatureSetup, hold?: Hold, items?: ReadonlyMap<string, string>) {
		this.api = api;
		this.hold = hold;
		this.items = items;
		// A report the session recorded while the run settles is not a wake: catch up before the phase is derived.
		sessionPhaseOf(api).onRefresh("reports", () => this.recorded());
	}

	/** Tells the session's phase which reports will wake it: from `add` until the session records them. */
	private publishWaking(): void {
		publishWaking(this.api, this.pending, this.retries, FAST_RETRIES + SLOW_RETRIES);
	}

	/** The queued reports that go now: those whose sibling's report is not about to join them (`hold`). Unknown state holds none. */
	private ready(): Report[] {
		if (!this.hold || this.queued.length === 0) return this.queued;
		try {
			const held = this.hold(this.queued.map((report) => report.details.id));
			return held.size === 0 ? this.queued : this.queued.filter((report) => !held.has(report.details.id));
		} catch {
			return this.queued;
		}
	}

	/** Whether the parent is between turns; a replaced session counts as idle (its reports go through recovery). */
	private parentIdle(): boolean {
		try {
			return this.idle();
		} catch {
			return true;
		}
	}

	/** Sends what does not wait at the end of this tick (`ready`); checked again when the timer fires. */
	private schedule(): void {
		if (this.timer || this.ready().length === 0) return;
		// The rest of this tick still joins the batch: reports added in one loop (recovered ones) remain one wake.
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.flushReady();
		}, 0);
		this.timer.unref?.();
	}

	/** Sends the queued reports that do not wait (`ready`, which fails open); the held ones stay queued for their sibling. */
	private flushReady(): void {
		const ready = this.ready();
		if (ready.length > 0) this.flush(ready);
	}

	/** What the batch waits for may have changed (a sibling's run ended, or its report build stalled): check again. */
	reportingChanged(): void {
		this.schedule();
	}

	start(
		session: ReceiptSession,
		isIdle?: () => boolean,
		warn?: (text: string) => void,
		replaceQueued?: (details: object, content: string) => boolean,
	): void {
		this.persist();
		this.session = session;
		this.idle = isIdle ?? (() => true);
		this.warn = warn ?? (() => undefined);
		this.replaceQueued = replaceQueued ?? (() => false);
		this.receipts = new ReportReceipts();
		this.noticed.clear();
		this.recorded();
	}

	/** Session entries, rather than send-call returns, acknowledge accepted reports. */
	recorded(): void {
		if (!this.session) return;
		this.receipts.scan(this.session);
		for (const [id, report] of this.pending) {
			if (this.receipts.has(id)) {
				try {
					this.settle(report);
				} catch {
					// Retry cleanup on the next tick; the session receipt prevents another delivery.
				}
			}
		}
		if (this.pending.size === 0) {
			this.stopClock?.();
			this.stopClock = undefined;
		}
	}

	add(report: Report): void {
		report.reportId ??= crypto.randomUUID();
		if (this.receipts.has(report.reportId)) {
			this.settle(report);
			return;
		}
		// A new receipt ID cannot reopen a stopped execution or contribute a wake to its batch.
		if (claims.has(report) && this.receipts.wasStopped(report.details)) return archiveStaleClaim(report);
		const existing = this.pending.get(report.reportId);
		if (existing) {
			const claim = claims.get(report);
			if (claim && !claims.has(existing)) {
				claims.set(existing, claim);
				claims.delete(report);
			} else if (report !== existing) this.removeClaim(report);
			return;
		}
		this.pending.set(report.reportId, report);
		if (!claims.has(report) && this.pendingDir) {
			const file = savePendingReport(this.pendingDir, report.details.id, report);
			if (file) {
				const claim = `${file}${claimSuffix(CLAIM_MARKER)}`;
				try {
					fs.renameSync(file, claim);
					claims.set(report, { claim, file });
				} catch {
					// The saved copy remains available to the next pending-report scan.
				}
			}
		}
		this.queued.push(report);
		this.stopClock ??= onSecond(() => this.recorded());
		this.schedule();
	}

	/** Sends `only` (every queued report by default) as one batch; batches `> WAVE_DIGEST_THRESHOLD` collapse into one wave digest. */
	flush(only: readonly Report[] = this.queued): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		const batch = only.filter((report) => report.reportId && this.pending.has(report.reportId));
		this.queued = only === this.queued ? [] : this.queued.filter((report) => !only.includes(report));
		const wake = batch.some((report) => report.wake);
		const busy = !this.parentIdle();
		this.notify(batch);
		const last = batch.at(-1);
		if (wake && last && !last.wake) {
			last.wake = true;
			rewriteClaim(last);
		}
		if (batch.length > WAVE_DIGEST_THRESHOLD) {
			const wave = buildWaveDigest(batch, this.items);
			this.waves.set(wave.details, batch);
			for (const report of batch) this.sent.set(report, wave.details);
			try {
				const sending = sendAgentReport(this.api, wave.report, wave.details, undefined, wake);
				if (sending && typeof sending.then === "function")
					void Promise.resolve(sending).catch(() => batch.forEach((report) => this.retry(report)));
			} catch {
				for (const report of batch) this.retain(report);
			}
			this.recorded();
			return;
		}
		batch.forEach((report, index) => {
			if (!report.reportId || this.pending.get(report.reportId) !== report) return;
			try {
				const details = { ...report.details, reportId: report.reportId };
				this.sent.set(report, details);
				const sending = sendAgentReport(
					this.api,
					report,
					details,
					this.items?.get(report.details.id),
					wake && (busy || index === batch.length - 1),
				);
				if (sending && typeof sending.then === "function")
					void Promise.resolve(sending).catch(() => this.retry(report));
			} catch {
				this.retain(report);
			}
		});
		this.recorded();
	}

	/** Short mid-turn notice for non-clean background finishes (`stepEnded` delivers before the next model request). */
	private notify(batch: Report[]): void {
		if (this.parentIdle()) return;
		for (const report of batch) {
			const id = report.reportId;
			if (!id || !report.wake || this.noticed.has(id) || !noticeWanted(report)) continue;
			this.noticed.add(id);
			this.noticesWaiting.add(id);
		}
	}

	/**
	 * A run is being resumed: what its unread reports say about waiting and unanswered asks is about to be false. Each is
	 * marked wherever it waits (the batch window, its recovery copy, the session's queue). One already recorded was read.
	 */
	supersede(id: string): void {
		this.recorded();
		for (const report of markSuperseded(this.pending.values(), id)) {
			const details = this.sent.get(report);
			// A wave digest is rebuilt from every report of its batch, never overwritten by one child's text.
			const batch = details ? this.waves.get(details) : undefined;
			const content = batch ? buildWaveDigest(batch, this.items).report.content : report.content;
			try {
				if (details && !this.replaceQueued(details, content)) wakeGateOf(this.api).replaceHeld(details, content);
			} catch {
				// The session was replaced: the report goes to the next one from its recovery copy, marked.
			}
		}
	}

	/** A step of the parent's turn ran tools, so another request follows: the notices of reports it has not read join that request. */
	stepEnded(): void {
		const waiting = this.noticesWaiting;
		this.noticesWaiting = new Set();
		for (const id of waiting) {
			const report = this.pending.get(id);
			// The report itself arrived first: its notice has nothing to add. A resume made it out of date.
			if (!report || report.superseded) continue;
			try {
				void Promise.resolve(
					this.api.session.sendMessage(
						{ customType: NOTICE_TYPE, content: noticeText(report), display: false, details: { reportId: id } },
						{ triggerTurn: false },
					),
				).catch(() => undefined);
			} catch {
				// The notice is best effort; the report itself is delivered and recorded.
			}
		}
	}

	private retry(report: Report): void {
		const id = report.reportId;
		if (!id || this.pending.get(id) !== report) return;
		this.recorded();
		if (!this.pending.has(id)) return;
		const retry: { attempts: number; timer?: NodeJS.Timeout; told?: boolean } = this.retries.get(id) ?? { attempts: 0 };
		if (retry.timer) return;
		if (retry.attempts >= FAST_RETRIES + SLOW_RETRIES) {
			// The report stays claimed: `retryExhausted` sends it again after the next settled turn, and shutdown saves it.
			this.retries.set(id, retry);
			this.publishWaking();
			if (!retry.told) {
				retry.told = true;
				this.warn(`The report of ${report.details.id} could not be delivered; it is retried after the next turn.`);
			}
			return;
		}
		retry.attempts++;
		retry.timer = setTimeout(
			() => {
				retry.timer = undefined;
				if (this.pending.get(id) !== report) return;
				// A retry waits for a sibling like a first send, and never takes held reports along.
				this.queued.push(report);
				this.flushReady();
			},
			retry.attempts <= FAST_RETRIES
				? 1000 * 2 ** (retry.attempts - 1)
				: SLOW_RETRY_MS * 2 ** (retry.attempts - FAST_RETRIES - 1),
		);
		retry.timer.unref?.();
		this.retries.set(id, retry);
	}

	/** A turn just settled, so the session can take messages again: one more send of each report the timed retries gave up on. */
	retryExhausted(): void {
		let any = false;
		for (const [id, retry] of this.retries) {
			const report = this.pending.get(id);
			if (!report || retry.timer || retry.attempts < FAST_RETRIES + SLOW_RETRIES) continue;
			this.queued.push(report);
			any = true;
		}
		if (any) this.flushReady();
	}

	/** The children whose reports are held for delivery now, so nobody tells the model they went silent. */
	pendingIds(): ReadonlySet<string> {
		return new Set([...this.pending.values()].map((report) => report.details.id));
	}

	private clearRetry(id: string | undefined): void {
		if (!id) return;
		clearTimeout(this.retries.get(id)?.timer);
		this.retries.delete(id);
	}

	/** Saves what is still queued for the next start of the session (a shutdown that does not send it). */
	persist(): void {
		this.recorded();
		clearTimeout(this.timer);
		this.timer = undefined;
		this.stopClock?.();
		this.stopClock = undefined;
		const batch = [...this.pending.values()];
		this.queued = [];
		this.noticesWaiting.clear();
		for (const report of batch) this.retain(report);
	}

	/** The report reached Octocode (or is a copy of one that did): its pending file is no longer needed. */
	private settle(report: Report): void {
		this.removeClaim(report);
		this.clearRetry(report.reportId);
		if (report.reportId) {
			this.pending.delete(report.reportId);
			this.noticesWaiting.delete(report.reportId);
		}
	}

	private removeClaim(report: Report): void {
		const claim = claims.get(report);
		if (claim) fs.rmSync(claim.claim, { force: true });
		claims.delete(report);
	}

	/** The report did not reach Octocode: it goes back to the pending folder, and may be queued again when taken. */
	private retain(report: Report): void {
		this.clearRetry(report.reportId);
		if (report.reportId !== undefined) {
			this.pending.delete(report.reportId);
			this.noticesWaiting.delete(report.reportId);
		}
		const claim = claims.get(report);
		claims.delete(report);
		if (claim) {
			try {
				fs.renameSync(claim.claim, claim.file);
			} catch {
				// The claim is gone; nothing to give back.
			}
		} else if (this.pendingDir) savePendingReport(this.pendingDir, report.details.id, report);
	}
}
