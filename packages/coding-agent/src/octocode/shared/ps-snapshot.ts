import { execFile } from "node:child_process";
import { PS_UTC_ENV, utcSeconds } from "@octocodeai/octocode-common/process-start";

/** One process as the single `ps -A` lists it; `started` is whole seconds since the epoch, undefined when `ps` printed none. */
export interface PsRow {
	pid: number;
	ppid: number;
	pgid: number;
	/** `ps` state: a zombie (`Z…`) has exited already. */
	stat: string;
	/** Percent of one core. */
	cpu: number;
	/** Resident set size in KiB. */
	rssKb: number;
	started: string | undefined;
	command: string;
}

/** The process table of one read: `at` is `Date.now()` when `ps` started, so every process it lists started at or before it. */
export interface PsSnapshot {
	at: number;
	rows: ReadonlyMap<number, PsRow>;
}

/** The one `ps` this app runs for the whole table: every caller's columns, so one read answers all of them. */
const PS_FIELDS = "pid=,ppid=,pgid=,stat=,%cpu=,rss=,lstart=,command=";
const PS_COMMAND = `ps -A -o ${PS_FIELDS}`;
/** A read is shared for this long after it finishes; a new one starts only after it. */
export const PS_CACHE_MS = 1000;
/**
 * `ps` bound: a hung `ps` must not leave a sweep waiting forever. Measured on a 12-core machine (555 processes, 50 reads):
 * 0.1 s idle, 0.6 s with 120 busy processes; it is killed only at about 400 (p50 1.8 s), where the monitor retries.
 * Reproduce with `scripts/ps-load-probe.ts`.
 */
export const PS_TIMEOUT_MS = 2000;

/**
 * The bound one `ps` runs under: `OCTOCODE_PS_TIMEOUT_MS` (a positive number) lowers it, never raises it, because the file
 * tool's abort grace is derived from `PS_TIMEOUT_MS`.
 */
export function psTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const asked = Number(env.OCTOCODE_PS_TIMEOUT_MS);
	return Number.isFinite(asked) && asked > 0 ? Math.min(asked, PS_TIMEOUT_MS) : PS_TIMEOUT_MS;
}

const ROW =
	/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)(?:\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?:\s+(.*))?)?\s*$/;

/**
 * Parses the output of the one `ps` (printed in UTC). A row `ps` printed without a start time stays listed (started
 * undefined): dropping it would read as "gone". Lines that do not parse are dropped.
 */
export function parsePsTable(text: string): Map<number, PsRow> {
	const rows = new Map<number, PsRow>();
	for (const line of text.split("\n")) {
		const match = ROW.exec(line);
		if (!match) continue;
		const pid = Number(match[1]);
		rows.set(pid, {
			pid,
			ppid: Number(match[2]),
			pgid: Number(match[3]),
			stat: match[4],
			cpu: Number(match[5]),
			rssKb: Number(match[6]),
			started: match[7] === undefined ? undefined : utcSeconds(match[7]),
			command: (match[8] ?? "").trim(),
		});
	}
	return rows;
}

/** Not processes of interest: the `ps` that just read the table, and exited children not yet reaped. */
export const isTableNoise = (row: PsRow): boolean =>
	row.command.startsWith(PS_COMMAND) || row.command.includes("<defunct>");

/**
 * A `ps` read that failed in a way the next read usually does not: killed by its timeout, killed by a signal from
 * elsewhere (memory pressure, a group kill), or exited non-zero with nothing it could name. Node words all three as a bare
 * "Command failed: ps …"; a missing `ps` or output past `maxBuffer` will not heal and stay plain errors.
 */
export class PsTransientError extends Error {
	constructor(message: string, cause: unknown) {
		super(message, { cause });
		this.name = "PsTransientError";
	}
}

/** `ps` was killed by its timeout (`psTimeoutMs`, the value it ran under): transient on a loaded machine, unlike a missing `ps`. */
export class PsTimeoutError extends PsTransientError {
	readonly timeoutMs: number;
	constructor(timeoutMs: number, cause: unknown) {
		super(`ps failed: timed out after ${timeoutMs} ms`, cause);
		this.name = "PsTimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

interface ExecFailure extends Error {
	killed?: boolean;
	signal?: NodeJS.Signals | null;
	code?: number | string | null;
}

/** What a failed `ps` was: a typed transient failure, or a plain error that retrying will not change. */
function classifyPsFailure(error: ExecFailure, timeoutMs: number, stderr: string): Error {
	// Node kills `ps` when its output passes maxBuffer: that is not transient, so it is not a timeout.
	if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
		return new Error(`ps failed: ${error.message}`, { cause: error });
	// A timeout kills `ps` with no exit code and no stderr.
	if (error.killed) return new PsTimeoutError(timeoutMs, error);
	if (error.signal) return new PsTransientError(`ps failed: killed by ${error.signal}`, error);
	// A numeric code is an exit status; a string code (ENOENT, EACCES) is a spawn failure.
	if (typeof error.code === "number") {
		const said = stderr.trim().split("\n")[0];
		return said
			? new Error(`ps failed: exited with code ${error.code}: ${said}`, { cause: error })
			: new PsTransientError(`ps failed: exited with code ${error.code} and no message`, error);
	}
	return new Error(`ps failed: ${error.message}`, { cause: error });
}

function spawnPs(): Promise<string> {
	const timeoutMs = psTimeoutMs();
	return new Promise((resolve, reject) => {
		execFile(
			"ps",
			["-A", "-o", PS_FIELDS],
			{ encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: PS_UTC_ENV() },
			(error, stdout, stderr) => {
				if (!error) return resolve(stdout);
				reject(classifyPsFailure(error, timeoutMs, stderr));
			},
		);
	});
}

let cached: { snapshot: PsSnapshot; doneAt: number } | undefined;
let loading: { at: number; read: Promise<PsSnapshot> } | undefined;

function startRead(): { at: number; read: Promise<PsSnapshot> } {
	const at = Date.now();
	const entry = { at, read: undefined as unknown as Promise<PsSnapshot> };
	entry.read = (async () => {
		try {
			const snapshot = { at, rows: parsePsTable(await spawnPs()) };
			cached = { snapshot, doneAt: Date.now() };
			return snapshot;
		} finally {
			if (loading === entry) loading = undefined;
		}
	})();
	return entry;
}

/** `fresh`: the table must have been read after this call (a decision to signal, or to find a process just started). */
export interface PsReadOptions {
	fresh?: boolean;
}

/**
 * The process table, the only place `ps` is spawned for it. A read is reused for `PS_CACHE_MS` after it finished, and
 * callers that ask while one runs share it (one snapshot is kept, so memory is bounded). A `fresh` caller takes only a
 * read that started after it asked, so a process it just spawned is listed. Undefined on Windows. A failed read (no
 * `ps`, a timeout) rejects for every waiter and is not kept: the next caller reads again.
 */
export function readPsSnapshot(options: PsReadOptions = {}): Promise<PsSnapshot | undefined> {
	if (process.platform === "win32") return Promise.resolve(undefined);
	const asked = Date.now();
	const usable = (at: number) => !options.fresh || at >= asked;
	if (cached && usable(cached.snapshot.at) && asked - cached.doneAt < PS_CACHE_MS)
		return Promise.resolve(cached.snapshot);
	if (!loading || !usable(loading.at)) loading = startRead();
	return loading.read;
}

/** Tests: forget the kept snapshot. */
export function resetPsSnapshot(): void {
	cached = undefined;
	loading = undefined;
}

/** Pauses before each retry of a transient `ps` failure: three reads in all, at most 3 × `PS_TIMEOUT_MS` + 1.5 s = 7.5 s. */
export const PS_RETRY_DELAYS_MS: readonly number[] = [500, 1000];

export interface PsRetry {
	delaysMs?: readonly number[];
	sleep?: (ms: number) => Promise<void>;
}

/**
 * `read`, again after each pause in `delaysMs` while it fails with a `PsTransientError`. Any other failure (no `ps`,
 * output too large) rejects at once; a transient one that persists rejects after the last read. For callers that act on
 * the table over time (the monitor, stuck-job checks, the process list), not for a decision that must be fresh.
 */
export async function readPsSnapshotWithRetry(
	read: () => Promise<PsSnapshot | undefined> = readPsSnapshot,
	{ delaysMs = PS_RETRY_DELAYS_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: PsRetry = {},
): Promise<PsSnapshot | undefined> {
	for (const delay of delaysMs) {
		try {
			return await read();
		} catch (error) {
			if (!(error instanceof PsTransientError)) throw error;
			await sleep(delay);
		}
	}
	return read();
}
