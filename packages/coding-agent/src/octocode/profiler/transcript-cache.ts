import fs from "node:fs";
import { SessionCodec } from "../../core/session-manager/codec.ts";
import { parseTranscript, prepare, type Prepared } from "./entries.ts";

/** A transcript larger than this is listed without requests instead of being held in memory. */
const MAX_BYTES = 256 * 1024 * 1024;
/** Transcript text kept parsed beyond the transcripts in use, in bytes: the least recently used go first. */
const CACHE_BYTES = 64 * 1024 * 1024;
/** A transcript loaded this recently is in use (a subscribed profiler loads each listed one every second): it is kept. */
const IN_USE_MS = 10_000;

interface Parsed {
	size: number;
	mtimeMs: number;
	/** The file's identity: a replaced file (written aside, renamed over) has another one. */
	ino: number;
	/** Bytes of `size` that ended in a newline: appended text is parsed from here. */
	offset: number;
	prepared: Prepared;
	/** Has read the lines up to `offset`, so appended lines stored against them read whole. */
	codec: SessionCodec;
	usedAt: number;
}

/**
 * Parses transcripts once per file state: a file that only grew is read from where the last parse stopped, an
 * unchanged one is not read at all, so repeated polls cost a stat each. Holds at most `maxBytes` of parsed text
 * besides the transcripts in use (loaded within `IN_USE_MS`), so an agent that ended or a session looked at once does
 * not stay in memory; an evicted transcript is parsed again when it is next loaded.
 */
export class TranscriptCache {
	/** Oldest use first: a load moves its file to the end. */
	private readonly files = new Map<string, Parsed>();
	private held = 0;
	private readonly maxBytes: number;

	constructor(maxBytes = CACHE_BYTES) {
		this.maxBytes = maxBytes;
	}

	/** Bytes of transcript text held parsed now. */
	get bytes(): number {
		return this.held;
	}

	load(file: string): Prepared | undefined {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			this.forget(file);
			return undefined;
		}
		if (stat.size > MAX_BYTES) {
			this.forget(file);
			return undefined;
		}
		const now = Date.now();
		const known = this.files.get(file);
		if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs && known.ino === stat.ino) {
			known.usedAt = now;
			this.files.delete(file);
			this.files.set(file, known);
			return known.prepared;
		}
		const grown = known !== undefined && known.ino === stat.ino && stat.size > known.offset;
		const start = grown ? known.offset : 0;
		let text: string;
		try {
			const fd = fs.openSync(file, "r");
			try {
				const buffer = Buffer.alloc(stat.size - start);
				fs.readSync(fd, buffer, 0, buffer.length, start);
				text = buffer.toString("utf8");
			} finally {
				fs.closeSync(fd);
			}
		} catch {
			this.forget(file);
			return undefined;
		}
		const complete = text.lastIndexOf("\n") + 1;
		const codec = grown ? known.codec : new SessionCodec();
		const entries = [...(grown ? known.prepared.entries : []), ...parseTranscript(text.slice(0, complete), codec)];
		const prepared = prepare(entries);
		this.forget(file);
		const parsed: Parsed = {
			size: stat.size,
			mtimeMs: stat.mtimeMs,
			ino: stat.ino,
			offset: start + Buffer.byteLength(text.slice(0, complete)),
			prepared,
			codec,
			usedAt: now,
		};
		this.files.set(file, parsed);
		this.held += parsed.offset;
		this.evict(now);
		return prepared;
	}

	private forget(file: string): void {
		const known = this.files.get(file);
		if (!known) return;
		this.files.delete(file);
		this.held -= known.offset;
	}

	/** Drops the least recently used transcripts until the cap holds; one in use stops it, as every later one is newer. */
	private evict(now: number): void {
		for (const [file, parsed] of this.files) {
			if (this.held <= this.maxBytes || now - parsed.usedAt < IN_USE_MS) return;
			this.forget(file);
		}
	}
}

/** A number per parse, so a check can tell an unchanged transcript (the cache returns the same parse) from a new one. */
const parseIds = new WeakMap<Prepared, number>();
let lastParseId = 0;
export function parseIdOf(prepared: Prepared): number {
	let id = parseIds.get(prepared);
	if (id === undefined) parseIds.set(prepared, (id = ++lastParseId));
	return id;
}
