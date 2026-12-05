import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import causes from "./causes.json" with { type: "json" };

/** What the harness logs in a debug run: a user-visible notice, a failed tool call, or a monitor finding. */
type ReflectKind = "notice" | "tool" | "monitor";

export interface ReflectEntry {
	kind: ReflectKind;
	level: "info" | "warning" | "error";
	message: string;
	/** Who raised it: the session, and the tool or rule. */
	source: string;
	/** What was seen behind it (a provider error, a tool reply), trimmed and redacted on write. */
	evidence?: string;
}

interface CauseRow {
	kind: ReflectKind | "*";
	pattern: string;
	cause: string;
	fix: string;
}

const ROWS = (causes.rows as CauseRow[]).map((row) => ({ ...row, regex: new RegExp(row.pattern, "i") }));

/** The probable cause and how-to-fix hint of `causes.json` for an entry: the first row whose kind and pattern match. */
function diagnose(kind: ReflectKind, text: string): { cause: string; fix: string } {
	const row = ROWS.find(
		(candidate) => (candidate.kind === "*" || candidate.kind === kind) && candidate.regex.test(text),
	);
	if (!row) throw new Error(`causes.json has no default row for ${kind}`);
	return { cause: row.cause, fix: row.fix };
}

/** The log stays under this size: past it, the oldest entries go until it is half full. */
const REFLECT_MAX_BYTES = 256 * 1024;
const EVIDENCE_MAX_CHARS = 1_000;

const oneLine = (text: string, max: number) => {
	const flat = redactSecrets(text).replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** One entry as Markdown: a heading with time, level and kind, then its fields. */
function formatEntry(entry: ReflectEntry, at: number): string {
	const message = oneLine(entry.message, EVIDENCE_MAX_CHARS);
	const { cause, fix } = diagnose(entry.kind, message);
	return [
		`## ${new Date(at).toISOString()} · ${entry.level} · ${entry.kind}`,
		`- Message: ${message}`,
		`- Source: ${entry.source}`,
		`- Evidence: ${entry.evidence ? oneLine(entry.evidence, EVIDENCE_MAX_CHARS) : "none recorded"}`,
		`- Probable cause: ${cause}`,
		`- How to fix: ${fix}`,
		"",
	].join("\n");
}

/**
 * One session's writer of the debug log, `<workspace>/.octocode/REFLECT.md`, which other sessions and the agent share:
 * each entry is appended once per session (by kind, level and message), and the file is kept under `maxBytes`.
 */
export class ReflectLog {
	readonly file: string;
	readonly #maxBytes: number;
	readonly #now: () => number;
	readonly #seen = new Set<string>();

	constructor(file: string, options: { maxBytes?: number; now?: () => number } = {}) {
		this.file = file;
		this.#maxBytes = options.maxBytes ?? REFLECT_MAX_BYTES;
		this.#now = options.now ?? Date.now;
	}

	/** Appends `entry` unless this session logged it already; returns whether it wrote. */
	append(entry: ReflectEntry): boolean {
		const key = `${entry.kind}\u0000${entry.level}\u0000${entry.message}`;
		if (this.#seen.has(key)) return false;
		this.#seen.add(key);
		const text = `${formatEntry(entry, this.#now())}\n`;
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		this.#makeRoom(Buffer.byteLength(text));
		fs.appendFileSync(this.file, text);
		return true;
	}

	/** Drops the oldest entries when `incoming` more bytes would pass the bound, keeping at most half of it. */
	#makeRoom(incoming: number): void {
		let size: number;
		try {
			size = fs.statSync(this.file).size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (size + incoming <= this.#maxBytes) return;
		const entries = fs.readFileSync(this.file, "utf8").split(/^(?=## )/m);
		const keep: string[] = [];
		let bytes = incoming;
		for (let index = entries.length - 1; index >= 0; index--) {
			bytes += Buffer.byteLength(entries[index]);
			if (bytes > this.#maxBytes / 2) break;
			keep.unshift(entries[index]);
		}
		fs.writeFileSync(this.file, keep.join(""));
	}
}
