import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { registeredSecretValues, registeredSecretValuesVersion } from "@octocodeai/octocode-common/sanitize";
import type { RequestTrace } from "@octocodeai/octocode-ai";
import { restoreBashResult } from "../tools/bash/stored-result.ts";
import { requireRustCoreNapi, type NapiSessionCodec } from "../rust-core/napi-bridge.ts";
import { holdsSnapshots, SnapshotIndex } from "./codec-snapshots.ts";
import { isTraceDelta, TraceIndex } from "./codec-trace.ts";

/**
 * How entries are stored in a session file. In memory an entry is whole; on disk it leaves out what an earlier line of
 * the same file already holds:
 *
 * | Field | Stored as |
 * | --- | --- |
 * | an assistant message's `requestTrace` | the layers after the prefix it shares with an earlier trace |
 * | a system message's prompt text, sections and tool declarations, also inside a compaction | a hash of a part written earlier |
 * | a bash result's `details.output` and `structuredContent.output` | a span of its content text, or the path of its saved full output (`stored-result.ts` reads it back) |
 *
 * Credentials are removed from an entry's text as it is encoded; the entry in memory is unchanged.
 *
 * Encoding is the Rust runtime's (`crates/octocode-core-session/src/codec.rs`): `line` gives the line that stores an
 * entry, and the codec there follows the file in order. Decoding stays here: it gives the whole entries back, sharing
 * the layers of traces in memory (`trace-chain.ts`).
 *
 * References point only at earlier lines of the same file, so a lone file reads whole: copy, fork, export and archive
 * need nothing else. Files written before this format hold whole entries, which read unchanged. One codec follows one
 * file in order: `line` an entry, write it, then `observe` it; `decode` reads a line and observes it.
 */

type Record_ = Record<string, unknown>;

function messageOf(entry: Record_): Record_ | undefined {
	return entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
}

const isBashResult = (message: Record_ | undefined): message is Record_ =>
	message?.role === "toolResult" && message.toolName === "bash";

/** How many of the newest request traces of a file the Rust codec compares a new one with. */
const TRACES_KEPT = 8;

/** The credential values the Rust writer redacts, as of this version of the registry. */
let sentSecrets = -1;

/** Whether `entry` changes what later lines of its file may refer to: a request trace or a system message. */
function holdsReferences(entry: Record_): boolean {
	const message = messageOf(entry);
	return (message?.role === "assistant" && isRecord(message.requestTrace)) || holdsSnapshots(entry);
}

/** The addon, told the credential values registered so far. */
export function secretAwareAddon() {
	const addon = requireRustCoreNapi();
	const version = registeredSecretValuesVersion();
	if (version !== sentSecrets) {
		addon.setSessionSecretValues(registeredSecretValues());
		sentSecrets = version;
	}
	return addon;
}

/**
 * `entry` with credentials removed from its text by the rules the session writer applies (the Rust redaction): for an
 * entry shown from memory, such as an export. System messages, request traces, signatures and images stay as written.
 */
export function redactSessionEntry<T extends object>(entry: T): T {
	const addon = secretAwareAddon();
	return redactStructured(entry, addon.redactEntryValue && ((value) => addon.redactEntryValue?.(value)), (json) =>
		addon.redactSessionEntry(json),
	);
}

/**
 * Redacts through the addon's object entry point when it has one. A value JSON text can hold but an object crossing
 * cannot (`undefined` members, functions, symbols) is refused as an invalid argument; that value takes the text route,
 * whose `JSON.stringify` drops or converts it as session lines do.
 */
function redactStructured<T>(
	value: T,
	structured: ((value: unknown) => unknown) | undefined,
	viaText: (json: string) => string,
): T {
	if (structured) {
		try {
			return structured(value) as T;
		} catch (error) {
			if ((error as { code?: unknown }).code !== "InvalidArg") throw error;
		}
	}
	return JSON.parse(viaText(JSON.stringify(value))) as T;
}

/**
 * `value` with credentials removed from every string it holds, by the Rust
 * redaction, so the rules and the registered credential values are the session writer's. Nothing is exempt, unlike
 * `redactSessionEntry`: for evidence shown to a client, such as a snapshot or an event.
 */
export function redactValue<T>(value: T): T {
	const addon = secretAwareAddon();
	return redactStructured(value, addon.redactValue && ((input) => addon.redactValue?.(input)), (json) =>
		addon.redactJsonValue(json),
	);
}

export class SessionCodec {
	private readonly traces = new TraceIndex();
	private readonly snapshots = new SnapshotIndex();
	private native: NapiSessionCodec | undefined;
	/** The entry the last `line` call encoded: its `observe` needs no second serialization. */
	private lined: object | undefined;
	/**
	 * Entries this file holds that the Rust codec has not been told of: a reader that never writes pays nothing. Only
	 * the newest few traces matter to a later line; every system message does.
	 */
	private queued: Record_[] = [];

	private writer(): NapiSessionCodec {
		const addon = secretAwareAddon();
		this.native ??= new addon.NapiSessionCodec();
		return this.native;
	}

	/** The line that stores `entry` against the lines observed so far, without its newline. Nothing is remembered until `observe`. */
	line(entry: object): string {
		const writer = this.writer();
		for (const held of this.queued) writer.observe(JSON.stringify(held));
		this.queued = [];
		this.lined = entry;
		return writer.line(JSON.stringify(entry));
	}

	/** Chain `trace` onto the recent observed trace it shares the longest prefix with, without observing it yet. */
	shareTrace(trace: RequestTrace): RequestTrace {
		return this.traces.share(trace);
	}

	/** Remember a whole entry the file now holds, so later lines can refer to it. */
	observe(entry: object): void {
		const record = entry as Record_;
		const message = messageOf(record);
		const trace = message?.role === "assistant" ? message.requestTrace : undefined;
		if (typeof record.id === "string" && isRecord(trace) && !isTraceDelta(trace)) {
			this.traces.add(record.id, trace as unknown as RequestTrace);
		}
		this.snapshots.add(record);
		this.remember(entry);
	}

	/** Notes a whole entry the file holds, when later lines may refer to it, for the Rust codec. */
	private remember(entry: object): void {
		const record = entry as Record_;
		if (!holdsReferences(record)) return;
		if (entry === this.lined) {
			this.lined = undefined;
			if (this.native?.observeLast()) return;
		}
		this.queued.push(record);
		if (!holdsSnapshots(record) && this.queued.filter((held) => !holdsSnapshots(held)).length > TRACES_KEPT) {
			this.queued.splice(
				this.queued.findIndex((held) => !holdsSnapshots(held)),
				1,
			);
		}
	}

	/** The whole entry a stored line holds, remembered for the lines after it. Anything else passes through. */
	decode<T>(record: T): T {
		if (!isRecord(record)) return record;
		let entry = this.snapshots.decode(record);
		const message = messageOf(entry);
		const trace = message?.role === "assistant" ? message.requestTrace : undefined;
		if (isTraceDelta(trace)) {
			// A base this file does not hold (a damaged file) leaves the delta as written.
			const whole = this.traces.decode(trace);
			if (whole) entry = { ...entry, message: { ...message, requestTrace: whole } };
		} else if (isRecord(trace) && Array.isArray(trace.layers)) {
			const shared = this.traces.share(trace as unknown as RequestTrace);
			entry = { ...entry, message: { ...message, requestTrace: shared } };
		} else if (isBashResult(message)) {
			const result = restoreBashResult(message);
			if (result !== message) entry = { ...entry, message: result };
		}
		const decoded = messageOf(entry)?.requestTrace;
		if (typeof entry.id === "string" && isRecord(decoded) && !isTraceDelta(decoded)) {
			this.traces.add(entry.id, decoded as unknown as RequestTrace);
		}
		this.remember(entry);
		return entry as T;
	}
}

/** The lines of a new file holding `entries` in order, and the codec that has observed them. */
export function encodeSessionLines(entries: readonly object[]): { lines: string[]; codec: SessionCodec } {
	const codec = new SessionCodec();
	const lines = entries.map((entry) => {
		const line = codec.line(entry);
		codec.observe(entry);
		return line;
	});
	return { lines, codec };
}

/** The whole entries of a file's parsed lines, in file order. */
export function decodeSessionRecords<T>(records: readonly T[]): T[] {
	const codec = new SessionCodec();
	return records.map((record) => codec.decode(record));
}
