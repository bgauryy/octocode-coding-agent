import { Worker } from "node:worker_threads";
import { agentDbPath, archiveIndexDbPath } from "../../../storage/state-paths.ts";
import { onSegmentWritten } from "../archive.ts";
import type { Scored } from "../rank/score.ts";
import type { Filtered, RankFile } from "../rank/scan.ts";
import type { CollectedHistoryBatch, CollectVectorsInput } from "../vectors/collect-worker.ts";
import { abortable } from "../vectors/embedder.ts";
import { modelCacheDir } from "../vectors/models.ts";
import { createCoalescer } from "./coalesce.ts";
import { IndexCancelled, type IndexRequest, IndexService } from "./service.ts";

/**
 * The archive index as the main thread sees it: one worker per process (started at first use, stopped after
 * `IDLE_MS` without requests) runs every ranking and sync with its own connection to the index file, so neither
 * tokenizing nor SQLite work holds the main thread. A worker that cannot load leaves the process on an `IndexService`
 * on this thread, which yields between batches.
 */

const IDLE_MS = 60_000;

type Pending = { resolve(scored: Scored | undefined): void; reject(error: Error): void };

interface Running {
	file: string;
	worker?: Worker;
	inline?: IndexService;
	ready: boolean;
	pending: Map<number, Pending & { request: IndexRequest }>;
	/** Embedding requests, answered with vectors (they never run on this thread). */
	embeds?: Map<number, { resolve(vectors: Float32Array[]): void; reject(error: Error): void }>;
	/** Vector passage collection requests (forwarded to inline service if worker could not load). */
	collects?: Map<
		number,
		{
			input: CollectVectorsInput;
			cancel: SharedArrayBuffer;
			resolve(batch: CollectedHistoryBatch): void;
			reject(error: Error): void;
		}
	>;
}

let running: Running | undefined;
let nextId = 1;
/** Why this process ranks on its own thread: the worker's load error, kept so every ranking can say so. */
let loadFailure: string | undefined;

/** Set when the worker could not load and the index runs on this thread instead (slower, same results). */
export function archiveIndexFallback(): string | undefined {
	return loadFailure;
}
let idle: NodeJS.Timeout | undefined;

/** From source the worker is `worker-entry.ts`; the Node bundle ships it as `archive-index-worker.js` beside itself. */
const entry = () =>
	new URL(import.meta.url.endsWith(".ts") ? "./worker-entry.ts" : "./archive-index-worker.js", import.meta.url);

function settleAll(state: Running, error: Error): void {
	for (const { reject } of state.pending.values()) reject(error);
	state.pending.clear();
	for (const { reject } of state.embeds?.values() ?? []) reject(error);
	state.embeds?.clear();
	for (const { reject } of state.collects?.values() ?? []) reject(error);
	state.collects?.clear();
}

function start(file: string): Running {
	const state: Running = { file, ready: false, pending: new Map() };
	const worker = new Worker(entry(), { workerData: { file }, stdout: true, stderr: true });
	state.worker = worker;
	worker.on(
		"message",
		(
			message:
				| { ready: true }
				| {
						id: number;
						ok: boolean;
						scored?: Scored;
						vectors?: Float32Array[];
						collected?: CollectedHistoryBatch;
						cancelled?: boolean;
						error?: string;
				  },
		) => {
			if ("ready" in message) {
				state.ready = true;
				loadFailure = undefined;
				return;
			}
			const embed = state.embeds?.get(message.id);
			if (embed) {
				state.embeds!.delete(message.id);
				if (message.ok) embed.resolve(message.vectors ?? []);
				else embed.reject(new Error(message.error));
				scheduleIdle();
				return;
			}
			const collect = state.collects?.get(message.id);
			if (collect) {
				state.collects!.delete(message.id);
				if (message.ok && message.collected) collect.resolve(message.collected);
				else collect.reject(message.cancelled ? new IndexCancelled() : new Error(message.error));
				scheduleIdle();
				return;
			}
			const pending = state.pending.get(message.id);
			if (!pending) return;
			state.pending.delete(message.id);
			if (message.ok) pending.resolve(message.scored);
			else pending.reject(message.cancelled ? new IndexCancelled() : new Error(message.error));
			scheduleIdle();
		},
	);
	worker.on("error", (error) => {
		if (running === state) running = undefined;
		if (state.ready) {
			settleAll(state, error);
			return;
		}
		// The worker could not load (a layout without its file): this process runs the index on its own thread.
		loadFailure = error.message;
		for (const { reject } of state.embeds?.values() ?? []) reject(error);
		state.embeds?.clear();
		const inline: Running = { file, ready: true, inline: new IndexService(file, { yields: true }), pending: new Map() };
		running ??= inline;
		for (const [, { request, resolve, reject }] of state.pending) void send(running, request).then(resolve, reject);
		state.pending.clear();
		for (const [, { input, cancel, resolve, reject }] of state.collects ?? [])
			void sendCollect(running, input, cancel).then(resolve, reject);
		state.collects?.clear();
	});
	worker.on("exit", () => {
		if (running === state) running = undefined;
		settleAll(state, new Error("The archive index worker stopped."));
	});
	// Adding the first message listener refs the port again. Idle workers must be unref'd after registration.
	worker.unref();
	return state;
}

function send(state: Running, request: IndexRequest): Promise<Scored | undefined> {
	if (state.inline) return state.inline.run(request);
	const id = nextId++;
	return new Promise((resolve, reject) => {
		state.pending.set(id, { request, resolve, reject });
		state.worker!.ref();
		state.worker!.postMessage({ id, request });
	});
}

function sendCollect(
	state: Running,
	input: CollectVectorsInput,
	cancel: SharedArrayBuffer,
): Promise<CollectedHistoryBatch> {
	if (state.inline) return state.inline.collectVectors(input, cancel);
	const id = nextId++;
	return new Promise((resolve, reject) => {
		(state.collects ??= new Map()).set(id, { input, cancel, resolve, reject });
		state.worker!.ref();
		state.worker!.postMessage({ id, collect: { input, cancel } });
	});
}

function scheduleIdle(): void {
	clearTimeout(idle);
	if (running?.pending.size === 0 && !running.embeds?.size && !running.collects?.size) running.worker?.unref();
	idle = setTimeout(() => {
		if (running?.worker && running.pending.size === 0 && !running.embeds?.size && !running.collects?.size)
			void closeArchiveIndex();
	}, IDLE_MS);
	idle.unref();
}

function service(env: NodeJS.ProcessEnv): Running {
	const file = archiveIndexDbPath(agentDbPath(env));
	if (running && running.file !== file) void closeArchiveIndex();
	running ??= start(file);
	clearTimeout(idle);
	return running;
}

async function request(
	build: (cancel: SharedArrayBuffer) => IndexRequest,
	signal: AbortSignal | undefined,
	env: NodeJS.ProcessEnv,
): Promise<Scored | undefined> {
	signal?.throwIfAborted();
	const cancel = new SharedArrayBuffer(4);
	const onAbort = () => Atomics.store(new Int32Array(cancel), 0, 1);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return await send(service(env), build(cancel));
	} catch (error) {
		if (error instanceof IndexCancelled && signal?.aborted) throw signal.reason;
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		scheduleIdle();
	}
}

/** The first pass and scores of a keyword ranking of `files`, from the index and a scan of what it lacks. */
export async function rankArchive(
	files: readonly RankFile[],
	keywords: string,
	filtered: Filtered | undefined,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<Scored> {
	const scored = await request(
		(cancel) => ({
			type: "rank",
			files: files.map(({ file, label }) => ({ file, label })),
			keywords,
			...(filtered ? { filtered: [...filtered] } : {}),
			cancel,
		}),
		signal,
		env,
	);
	return scored!;
}

/**
 * Embeds `texts` with the local model in the worker, so neither the model nor its download touches this thread. Rejects
 * when the worker cannot run it (a process that runs the index on its own thread embeds nothing), the model fails, or
 * `signal` aborts (the wait ends at once; the model's native inference cannot be interrupted, so its result is dropped).
 */
export function embedInWorker(
	model: string,
	texts: readonly string[],
	kind: "passage" | "query",
	options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<Float32Array[]> {
	const { signal, env = process.env } = options;
	if (signal?.aborted) return Promise.reject(signal.reason);
	const state = service(env);
	if (state.inline || !state.worker) return Promise.reject(new Error("The embedding worker is not available."));
	const id = nextId++;
	return abortable(
		new Promise<Float32Array[]>((resolve, reject) => {
			(state.embeds ??= new Map()).set(id, { resolve, reject });
			state.worker!.ref();
			state.worker!.postMessage({ id, embed: { model, cacheDir: modelCacheDir(env), texts: [...texts], kind } });
		}),
		signal,
	).catch((error: unknown) => {
		state.embeds?.delete(id);
		scheduleIdle();
		throw error;
	});
}

/** Collects and SHA-1 diffs unembedded history passages in the archive-index worker, returning at most `input.maxDocs` docs. */
export async function collectVectorsInWorker(
	input: CollectVectorsInput,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<CollectedHistoryBatch> {
	signal?.throwIfAborted();
	const cancel = new SharedArrayBuffer(4);
	const onAbort = () => Atomics.store(new Int32Array(cancel), 0, 1);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return await sendCollect(service(env), input, cancel);
	} catch (error) {
		if (error instanceof IndexCancelled && signal?.aborted) throw signal.reason;
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		scheduleIdle();
	}
}

/** Indexes what changed among `paths` in the background; `prune` also drops files gone from disk. */
export function syncArchiveIndex(
	paths: readonly string[],
	options: { prune?: boolean; signal?: AbortSignal } = {},
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	return request(
		(cancel) => ({ type: "sync", paths: [...paths], ...(options.prune ? { prune: true } : {}), cancel }),
		options.signal,
		env,
	).then(() => undefined);
}

/**
 * A segment is indexed when it is written, so a search (a subagent's first included) finds it indexed; the startup sync
 * only repairs what this missed. Writes in a burst (a compaction writes a segment, a library refresh follows) share one
 * sync after `SEGMENT_SYNC_DELAY_MS`, so a burst costs one request to the worker, never one per file. The first sync
 * starts the worker (one thread with its own index connection, stopped after `IDLE_MS` without requests).
 */
const SEGMENT_SYNC_DELAY_MS = 300;
const segmentSyncs = createCoalescer(async (writes: Array<{ file: string; env: NodeJS.ProcessEnv }>) => {
	const byEnv = new Map<NodeJS.ProcessEnv, string[]>();
	for (const { file, env } of writes) byEnv.set(env, [...(byEnv.get(env) ?? []), file]);
	for (const [env, files] of byEnv) await syncArchiveIndex(files, {}, env);
}, SEGMENT_SYNC_DELAY_MS);
onSegmentWritten((file, env) => segmentSyncs.add({ file, env }));

/** Stops the worker (or closes the index on this thread) once its queued requests are done. */
export async function closeArchiveIndex(): Promise<void> {
	await segmentSyncs.flush();
	clearTimeout(idle);
	const state = running;
	running = undefined;
	if (!state) return;
	if (state.inline) return state.inline.close();
	const worker = state.worker!;
	const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
	// Held until it exits: an unref'd worker would let the process end before the index is closed.
	worker.ref();
	worker.postMessage({ close: true });
	await exited;
}
