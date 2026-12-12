import { type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import type { SessionInfo } from "./types.ts";

/**
 * Read by path and file identity. A newest-first scan larger than the budget must not evict its own
 * earlier results: otherwise the next scan reparses every file, including the newest. A later scan
 * can displace older entries, so a new or changed session is still admitted when the cache is full.
 */
let generation = 0;
export const beginListing = (): number => ++generation;

interface Kept {
	scan: number;
	identity: string;
	info: SessionInfo;
	/** What the entry counts against the budget. */
	size: number;
}
const parsedInfos = new Map<string, Kept>();
/** Parses running now, so two listings of one file at once (the picker's two scopes) parse it once. */
const parsing = new Map<string, { identity: string; promise: Promise<SessionInfo | null> }>();
let parsedTextLength = 0;
const PARSED_TEXT_MAX = 32 * 1024 * 1024;
/** Counted per entry for its fields other than text (dates, counts, the object). */
const ENTRY_OVERHEAD = 256;

const fileIdentity = (stats: Stats) => `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.ino}`;

const sizeOf = (info: SessionInfo): number =>
	info.allMessagesText.length +
	info.firstMessage.length +
	info.path.length +
	info.cwd.length +
	info.id.length +
	(info.name?.length ?? 0) +
	(info.parentSessionPath?.length ?? 0) +
	ENTRY_OVERHEAD;

function forget(filePath: string): void {
	const known = parsedInfos.get(filePath);
	if (!known) return;
	parsedInfos.delete(filePath);
	parsedTextLength -= known.size;
}

function keep(filePath: string, identity: string, info: SessionInfo, scan: number): void {
	forget(filePath);
	const size = sizeOf(info);
	if (size > PARSED_TEXT_MAX) return;
	while (parsedTextLength + size > PARSED_TEXT_MAX) {
		const oldest = parsedInfos.keys().next().value;
		if (oldest === undefined || parsedInfos.get(oldest)!.scan >= scan) return;
		forget(oldest);
	}
	parsedInfos.set(filePath, { identity, info, size, scan });
	parsedTextLength += size;
}

const copy = (info: SessionInfo | null): SessionInfo | null =>
	info ? { ...info, created: new Date(info.created), modified: new Date(info.modified) } : null;

/**
 * The listing of `filePath`: this process's last parse while the file's identity is unchanged, else `parse` (given the
 * stats the identity was taken from, so a change during the parse makes the next listing parse again). A listing that
 * asks while another parses the same file at the same identity takes that parse, or parses itself if it fails. Each
 * caller gets its own copy.
 */
export async function listedSessionInfo(
	filePath: string,
	parse: (stats?: Stats) => Promise<SessionInfo | null>,
	fileStats?: Stats,
	scan = beginListing(),
): Promise<SessionInfo | null> {
	const stats = fileStats ?? (await stat(filePath).catch(() => undefined));
	if (!stats) {
		forget(filePath);
		parsing.delete(filePath);
		return parse();
	}
	const identity = fileIdentity(stats);
	const known = parsedInfos.get(filePath);
	if (known?.identity === identity) {
		known.scan = Math.max(known.scan, scan);
		parsedInfos.delete(filePath);
		parsedInfos.set(filePath, known);
		return copy(known.info);
	}
	const running = parsing.get(filePath);
	if (running?.identity === identity) {
		const shared = await running.promise.then(copy, () => undefined);
		if (shared !== undefined) return shared;
		return parse(stats);
	}
	const promise = parse(stats).then((info) => {
		const kept = copy(info);
		// A newer identity may finish first, or the cache may have been cleared while this parse ran.
		if (parsing.get(filePath)?.promise === promise) {
			if (kept) keep(filePath, identity, kept, scan);
			else forget(filePath);
		}
		return info;
	});
	parsing.set(filePath, { identity, promise });
	const release = () => {
		if (parsing.get(filePath)?.promise === promise) parsing.delete(filePath);
	};
	promise.then(release, release);
	return copy(await promise);
}

/** The text the kept listings count, and how many there are (tests). */
export function listedSessionInfoUsage(): { entries: number; size: number } {
	return { entries: parsedInfos.size, size: parsedTextLength };
}

/** Forget every kept listing (tests). */
export function clearListedSessionInfos(): void {
	parsedInfos.clear();
	parsing.clear();
	parsedTextLength = 0;
}
