import { isOfflineModeEnabled } from "../../../utils/env-flag.ts";
import fs from "node:fs";
import path from "node:path";
import type { SessionUI } from "../../../core/features/index.ts";
import { notify } from "../../shared/commands.ts";
import { modelCacheDir, modelMb } from "./models.ts";

/**
 * What the terminal is told about semantic recall, and what `/memory embeddings` shows: the last failure, the backfill's
 * progress and the first-time model download. It lives on the main thread; the worker only reports errors and vectors.
 */

/** `unsupported on <platform>-<arch>` is the reason a failure starts with when the runtime cannot load there. */
export const UNSUPPORTED = "unsupported on ";
export const platformLabel = (): string => `${process.platform}-${process.arch}`;

export interface Progress {
	embedded: number;
	pending: number;
	at: number;
}

let failure: string | undefined;
let progress: Progress | undefined;
let sink: Pick<SessionUI, "notify"> | undefined;
let downloadAnnounced = false;
let readyAnnounced = false;

export const lastFailure = (): string | undefined => failure;
export const recordFailure = (reason: string): void => {
	failure = reason;
};
export const clearFailure = (): void => {
	failure = undefined;
};
export const recordProgress = (next: Progress): void => {
	progress = next;
};
export const lastProgress = (): Progress | undefined => progress;

/** Where the download lines are shown (the session's terminal); undefined (also resets them) removes it. */
export function useNoticeSink(ui: Pick<SessionUI, "notify"> | undefined): void {
	sink = ui;
	downloadAnnounced = false;
	readyAnnounced = false;
}

/** Whether `model` is already in the shared cache (a first use has to download it). */
export const modelCached = (model: string, env: NodeJS.ProcessEnv = process.env): boolean =>
	fs.existsSync(path.join(modelCacheDir(env), ...model.split("/")));

/** Shows "Downloading embedding model" once, when a use that will download it starts. */
export function noteDownloadStarted(model: string): void {
	if (!sink || downloadAnnounced || isOfflineModeEnabled() || modelCached(model)) return;
	downloadAnnounced = true;
	const mb = modelMb(model);
	notify(sink, `Downloading embedding model ${model}${mb === undefined ? "" : ` (${mb} MB)`}…`, "info");
}

/** Shows that the model is ready, when `noteDownloadStarted` said it was downloading. */
export function noteDownloadFinished(): void {
	if (!sink || !downloadAnnounced || readyAnnounced) return;
	readyAnnounced = true;
	notify(sink, "Embedding model ready: recall now also matches by meaning.", "info");
}
