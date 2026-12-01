import { setImmediate as yieldTurn } from "node:timers/promises";
import { type ArchiveIndexDb, type MirrorDb, openMirrorDb } from "../../../../../db/src/api.ts";
import type { Scored } from "../rank/score.ts";
import type { RankFile } from "../rank/scan.ts";
import type { LineRuns } from "../rank/line-runs.ts";
import {
	type CollectedHistoryBatch,
	type CollectVectorsInput,
	collectHistoryVectors,
} from "../vectors/collect-worker.ts";
import type { EmbedKind } from "../vectors/embedder.ts";
import { embedLocal } from "../vectors/local-model.ts";
import { rankIndexed } from "./query.ts";
import { openIndex, pruneMissing, syncFiles } from "./sync.ts";

/**
 * The archive index's one owner in a thread: it opens the index file, runs requests one at a time, and lets a ranking
 * cut in on a background sync (which stops between files and runs again after it). It runs in the archive-index worker
 * (`worker-entry.ts`), or on the caller's thread when that worker cannot load.
 */

export type IndexRequest =
	| {
			type: "rank";
			files: RankFile[];
			keywords: string;
			filtered?: Array<[number, LineRuns]>;
			/** Set to nonzero by the caller to cancel. */
			cancel: SharedArrayBuffer;
	  }
	| { type: "sync"; paths: string[]; prune?: boolean; cancel: SharedArrayBuffer };

export class IndexCancelled extends Error {
	constructor() {
		super("The archive index request was cancelled.");
	}
}

/** A background sync gave way to a ranking. */
class Preempted extends Error {}

export class IndexService {
	private index: ArchiveIndexDb | undefined;
	private readonly mirrors = new Map<string, MirrorDb & { close(): void }>();
	private tail: Promise<unknown> = Promise.resolve();
	private collectTail: Promise<unknown> = Promise.resolve();
	private ranksWaiting = 0;
	private readonly file: string;
	/** Yield to the event loop at each check (the caller's thread must keep serving its own work). */
	private readonly yields: boolean;

	constructor(file: string, options: { yields: boolean }) {
		this.file = file;
		this.yields = options.yields;
	}

	run(request: IndexRequest): Promise<Scored | undefined> {
		if (request.type === "rank") this.ranksWaiting++;
		const done = this.tail.then(() => this.execute(request));
		this.tail = done.catch(() => undefined);
		return done;
	}

	private async execute(request: IndexRequest): Promise<Scored | undefined> {
		const flag = new Int32Array(request.cancel);
		const rank = request.type === "rank";
		if (rank) this.ranksWaiting--;
		const check = async () => {
			if (Atomics.load(flag, 0) !== 0) throw new IndexCancelled();
			if (!rank && this.ranksWaiting > 0) throw new Preempted();
			if (this.yields || !rank) await yieldTurn();
		};
		// Inside one long file nothing yields: a cancellation is read straight from the flag.
		const poll = () => {
			if (Atomics.load(flag, 0) !== 0) throw new IndexCancelled();
		};
		poll();
		this.index ??= openIndex(this.file);
		if (rank) {
			const filtered = request.filtered ? new Map(request.filtered) : undefined;
			return rankIndexed(this.index, request.files, request.keywords, filtered, check, undefined, poll);
		}
		if (!this.index.fts) return undefined;
		try {
			await syncFiles(this.index, request.paths, check, undefined, poll);
			if (request.prune) pruneMissing(this.index);
		} catch (error) {
			if (!(error instanceof Preempted)) throw error;
			// Continues after the ranking that cut in.
			void this.run(request).catch(() => undefined);
		}
		return undefined;
	}

	/**
	 * Embeds `texts` with the local model. It does not queue behind rankings and syncs: the model runs natively, so the
	 * worker keeps serving them while it loads, downloads or infers.
	 */
	embed(model: string, cacheDir: string, texts: readonly string[], kind: EmbedKind): Promise<Float32Array[]> {
		return embedLocal(model, cacheDir, texts, kind);
	}

	/**
	 * Collects unembedded/changed history passages and SHA-1 diffs against `recall_vectors` on `mirrorFile` without
	 * touching the main thread or blocking archive rankings.
	 */
	collectVectors(input: CollectVectorsInput, cancel: SharedArrayBuffer): Promise<CollectedHistoryBatch> {
		const done = this.collectTail.then(async () => {
			const flag = new Int32Array(cancel);
			const poll = () => {
				if (Atomics.load(flag, 0) !== 0) throw new IndexCancelled();
			};
			const check = async () => {
				poll();
				while (this.ranksWaiting > 0) {
					await yieldTurn();
					poll();
				}
				if (this.yields) await yieldTurn();
			};
			poll();
			let mirror = this.mirrors.get(input.mirrorFile);
			if (!mirror?.db.isOpen) {
				mirror = openMirrorDb(input.mirrorFile);
				this.mirrors.set(input.mirrorFile, mirror);
			}
			return collectHistoryVectors(mirror.db, input, check, poll);
		});
		this.collectTail = done.catch(() => undefined);
		return done;
	}

	/** Closes the index and any mirror handle once the requests already queued are done. */
	async close(): Promise<void> {
		await Promise.all([this.tail, this.collectTail]);
		for (const mirror of this.mirrors.values()) mirror.close();
		this.mirrors.clear();
		this.index?.close();
		this.index = undefined;
	}
}
