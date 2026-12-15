import type { ProfileRequestOutcomes } from "@octocodeai/octocode-contracts/profiler";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { createHash } from "node:crypto";
import {
	stepMissState,
	type CacheMiss,
	type MissEntry,
	type MissMessage,
	type ModelPriceSource,
	type PreviousRequest,
} from "../../core/cache-stats.ts";
import { SessionCodec } from "../../core/session-manager/codec.ts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";

/**
 * A transcript line as the profiler reads it. Entries are parsed JSON, so every field is optional until checked; fields
 * the recording side adds later (`requestTrace`, `origin`) are read defensively and may be absent.
 */
export type Entry = Record<string, unknown> & { type: string; id: string };

/** A parsed transcript with the lookups every derivation needs; build it once per file state with `prepare`. */
export interface Prepared {
	entries: Entry[];
	byId: Map<string, number>;
	/** Positions of the assistant entries that were requests (they report prompt tokens), oldest first. */
	requests: number[];
	/**
	 * Per request index, the index of the request before it on its own branch (parent links), undefined for the first.
	 * After `/tree` the file holds several branches; a request compares with its parent's request, not the one written
	 * just before it. Entries without parent links follow file order.
	 */
	previous: Array<number | undefined>;
	outcomes: Map<number, ProfileRequestOutcomes>;
	/** Misses `core/cache-stats.ts` counts, keyed by the assistant entry's position. */
	misses: Map<number, CacheMiss>;
	/** The catalog the parse priced misses with; it also gives each model's minimum cacheable prompt. */
	models?: ModelPriceSource;
}

/**
 * Parses JSONL text; a line that is not a JSON object (a torn last write) is skipped. Lines are read whole through
 * `codec` (`session-manager/codec.ts`), which must have read the file's earlier lines: text appended later continues
 * with the same codec.
 */
export function parseTranscript(text: string, codec = new SessionCodec()): Entry[] {
	const entries: Entry[] = [];
	for (const line of text.split("\n")) {
		if (!line.startsWith("{")) continue;
		try {
			const value = codec.decode(JSON.parse(line) as Entry);
			if (typeof value.type === "string") entries.push(value);
		} catch {
			// A partially written line is read again once it is complete.
		}
	}
	return entries;
}

export function promptTokens(usage: Record<string, unknown>): number {
	return num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
}

interface PreparedCursor {
	latest: Map<string, number | undefined>;
	filed: number | undefined;
	missStateAfter: Map<string, PreviousRequest | undefined>;
	/** Prices full misses like the session scan does; without it their cache-read rate is 0. */
	models: ModelPriceSource | undefined;
}

const preparedCursors = new WeakMap<Prepared, PreparedCursor>();

/** An assistant reply as the miss calculation reads it, from a loose record. */
function missMessageOf(message: Record<string, unknown>): MissMessage {
	const usage = asRecord(message.usage);
	const cost = asRecord(usage.cost);
	return {
		role: str(message.role, ""),
		provider: str(message.provider, ""),
		model: str(message.model, ""),
		...(typeof message.responseModel === "string" ? { responseModel: message.responseModel } : {}),
		timestamp: num(message.timestamp),
		usage: {
			input: num(usage.input),
			cacheRead: num(usage.cacheRead),
			cacheWrite: num(usage.cacheWrite),
			cost: { input: num(cost.input), cacheRead: num(cost.cacheRead), cacheWrite: num(cost.cacheWrite) },
		},
		diagnostics: Array.isArray(message.diagnostics)
			? message.diagnostics.map((d) => {
					const found = asRecord(d);
					return { type: str(found.type, ""), details: { reason: asRecord(found.details).reason } };
				})
			: undefined,
	};
}

/** A loose transcript entry as the shared miss step (`core/cache-stats.ts`) reads it. */
function missEntryOf(entry: Entry): MissEntry {
	const message = entry.type === "message" ? asRecord(entry.message) : undefined;
	const usage = entry.type === "usage" ? asRecord(entry.usage) : undefined;
	return {
		type: entry.type,
		...(typeof entry.id === "string" ? { id: entry.id } : {}),
		...(typeof entry.parentId === "string" ? { parentId: entry.parentId } : {}),
		kind: typeof entry.kind === "string" ? entry.kind : undefined,
		provider: str(entry.provider, ""),
		model: str(entry.model, ""),
		timestamp: String(entry.timestamp),
		...(usage
			? { usage: { input: num(usage.input), cacheRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite) } }
			: {}),
		customType: typeof entry.customType === "string" ? entry.customType : undefined,
		data: entry.data,
		...(message
			? { message: message.role === "assistant" ? missMessageOf(message) : { role: str(message.role, "") } }
			: {}),
	};
}

export function str(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

export function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function sha(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

/** The assistant message of an entry that was a provider request, or undefined. */
function requestMessage(entry: Entry): Record<string, unknown> | undefined {
	if (entry.type !== "message") return undefined;
	const message = asRecord(entry.message);
	if (message.role !== "assistant") return undefined;
	return promptTokens(asRecord(message.usage)) > 0 ? message : undefined;
}

/** Count completed MCP results and compactions as the existing parent-link traversal visits them. */
function recordOutcome(
	outcomes: Map<number, ProfileRequestOutcomes>,
	request: number,
	entry: Entry,
	cloned?: Set<number>,
): void {
	const result = asRecord(entry.message);
	const toolName = str(result.toolName, "");
	const mcp = entry.type === "message" && result.role === "toolResult" && isMcpToolName(toolName);
	if (!mcp && entry.type !== "compaction") return;
	let counts = outcomes.get(request);
	if (!counts) {
		counts = { mcpResults: 0, validationErrors: 0, compactions: 0 };
		outcomes.set(request, counts);
		cloned?.add(request);
	} else if (cloned && !cloned.has(request)) {
		counts = { ...counts };
		outcomes.set(request, counts);
		cloned.add(request);
	}
	if (!mcp) {
		counts.compactions++;
		return;
	}
	counts.mcpResults++;
	if (result.isError !== true || typeof asRecord(result.details).server === "string") return;
	const text = Array.isArray(result.content) ? asRecord(result.content[0]).text : result.content;
	if (typeof text === "string" && text.startsWith(`Validation failed for tool "${toolName}":\n`))
		counts.validationErrors++;
}

function emptyPrepared(models?: ModelPriceSource): Prepared {
	const prepared: Prepared = {
		entries: [],
		byId: new Map(),
		requests: [],
		previous: [],
		outcomes: new Map(),
		misses: new Map(),
		models,
	};
	preparedCursors.set(prepared, {
		latest: new Map(),
		filed: undefined,
		missStateAfter: new Map(),
		models,
	});
	return prepared;
}

/** Drops incremental-append cursor state once a transcript is no longer actively growing. */
export function sealPrepared(prepared: Prepared): void {
	preparedCursors.delete(prepared);
}

/**
 * Extends `base` with newly appended `added` entries in O(added.length), returning a new `Prepared` reference so
 * parse-id change checks see the update without re-walking earlier entries.
 */
export function appendPrepared(base: Prepared, added: Entry[]): Prepared {
	const cursor = preparedCursors.get(base);
	if (!cursor) return prepare([...base.entries, ...added], base.models);
	if (added.length === 0) return base;
	const startIndex = base.entries.length;
	const entries = base.entries.length === 0 ? [...added] : [...base.entries, ...added];
	const byId = new Map(base.byId);
	const requests = [...base.requests];
	const previous = [...base.previous];
	const outcomes = new Map(base.outcomes);
	const misses = new Map(base.misses);
	const clonedOutcomes = new Set<number>();
	let { filed } = cursor;
	const { latest, missStateAfter } = cursor;

	for (let offset = 0; offset < added.length; offset++) {
		const entry = added[offset];
		const position = startIndex + offset;
		if (typeof entry.id === "string") byId.set(entry.id, position);
		const parent = entry.parentId;
		const before =
			typeof parent === "string" && latest.has(parent) ? latest.get(parent) : parent === null ? undefined : filed;
		const message = requestMessage(entry);
		filed = message ? requests.length : before;
		if (typeof entry.id === "string") latest.set(entry.id, filed);
		if (message) {
			previous.push(before);
			const usage = asRecord(message.usage);
			if (typeof usage.cost !== "object" || usage.cost === null)
				usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
			message.usage = usage;
			requests.push(position);
		} else if (before !== undefined) {
			recordOutcome(outcomes, before, entry, clonedOutcomes);
		}
		const { miss } = stepMissState(missStateAfter, missEntryOf(entry), cursor.models);
		if (message && miss) misses.set(position, miss);
	}

	const next: Prepared = { entries, byId, requests, previous, misses, outcomes, models: cursor.models };
	preparedCursors.set(next, { latest, filed, missStateAfter, models: cursor.models });
	// Only the latest generation continues appending; earlier ones fall back to full prepare if ever branched.
	preparedCursors.delete(base);
	return next;
}

/** `models` prices full misses as the session scan does; later `appendPrepared` calls keep it. */
export function prepare(entries: Entry[], models?: ModelPriceSource): Prepared {
	if (entries.length === 0) return emptyPrepared(models);
	const result = appendPrepared(emptyPrepared(models), entries);
	result.entries = entries;
	return result;
}
