import type { ProfileRequestOutcomes } from "@octocodeai/octocode-contracts/profiler";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { createHash } from "node:crypto";
import { cacheMissNoiseFloorTokens, type CacheMiss } from "../../core/cache-stats.ts";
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

const CLEARED_RESULTS_ENTRY = "octocode-cleared-results";

type ContextChange = "cleared-results" | "context-edit";

interface MissCursorState {
	promptTokens: number;
	modelKey: string;
	timestamp: number;
	reportedCache: boolean;
	promptChanged: boolean;
	contextChange?: ContextChange;
}

interface PreparedCursor {
	latest: Map<string, number | undefined>;
	filed: number | undefined;
	missStateAfter: Map<string, MissCursorState | undefined>;
}

const preparedCursors = new WeakMap<Prepared, PreparedCursor>();

function clearingBrokeCache(data: unknown): boolean {
	if (typeof data !== "object" || data === null) return true;
	const { trigger, rewriteAnyway } = data as { trigger?: unknown; rewriteAnyway?: unknown };
	return trigger === undefined ? rewriteAnyway !== true : trigger === "warm" || trigger === "limit";
}

function modelKeyOf(message: Record<string, unknown>): string {
	return `${str(message.provider, "")}/${str(message.responseModel ?? message.model, "")}`;
}

function apiMissReason(message: Record<string, unknown>): string | undefined {
	if (!Array.isArray(message.diagnostics)) return undefined;
	const found = message.diagnostics.find((d) => asRecord(d).type === "cache_miss");
	const reason = asRecord(asRecord(found).details).reason;
	return typeof reason === "string" ? reason : undefined;
}

function detectEntryMiss(prev: MissCursorState | undefined, message: Record<string, unknown>): CacheMiss | undefined {
	const usage = asRecord(message.usage);
	const input = num(usage.input);
	const cacheRead = num(usage.cacheRead);
	const cacheWrite = num(usage.cacheWrite);
	const prompt = input + cacheRead + cacheWrite;
	if (!prev || prompt <= 0 || (cacheRead + cacheWrite === 0 && !prev.reportedCache)) return undefined;
	const missedTokens = Math.min(prev.promptTokens, prompt) - cacheRead;
	const floor = cacheMissNoiseFloorTokens(str(message.provider, ""), str(message.responseModel ?? message.model, ""));
	if (missedTokens <= floor) return undefined;
	const cost = asRecord(usage.cost);
	const paidTokens = input + cacheWrite;
	const paidPerToken = paidTokens > 0 ? (num(cost.input) + num(cost.cacheWrite)) / paidTokens : 0;
	const readPerToken = cacheRead > 0 ? num(cost.cacheRead) / cacheRead : 0;
	const reason = apiMissReason(message);
	return {
		missedTokens,
		missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
		idleMs: Math.max(0, num(message.timestamp) - prev.timestamp),
		modelChanged: modelKeyOf(message) !== prev.modelKey,
		fullMiss: cacheRead === 0,
		promptChanged: prev.promptChanged,
		...(prev.contextChange ? { contextChange: prev.contextChange } : {}),
		...(reason ? { apiReason: reason } : {}),
	};
}

function stepMissState(
	stateAfter: Map<string, MissCursorState | undefined>,
	entry: Entry,
): { next: MissCursorState | undefined; miss?: CacheMiss } {
	let prev = entry.parentId && typeof entry.parentId === "string" ? stateAfter.get(entry.parentId) : undefined;
	let miss: CacheMiss | undefined;
	if (entry.type === "compaction" || entry.type === "branch_summary") {
		prev = undefined;
	} else if (entry.type === "usage" && entry.kind === "cache_warm") {
		const usage = asRecord(entry.usage);
		const prompt = promptTokens(usage);
		if (prompt > 0) {
			prev = {
				promptTokens: prompt,
				modelKey: `${str(entry.provider, "")}/${str(entry.model, "")}`,
				timestamp: Date.parse(String(entry.timestamp)),
				reportedCache: true,
				promptChanged: prev?.promptChanged ?? false,
				...(prev?.contextChange ? { contextChange: prev.contextChange } : {}),
			};
		}
	} else if (entry.type === "message") {
		const message = asRecord(entry.message);
		if (message.role === "system") {
			if (prev) prev = { ...prev, promptChanged: true };
		} else if (message.role === "assistant") {
			miss = detectEntryMiss(prev, message);
			const usage = asRecord(message.usage);
			const prompt = promptTokens(usage);
			if (prompt > 0) {
				prev = {
					promptTokens: prompt,
					modelKey: modelKeyOf(message),
					timestamp: num(message.timestamp),
					reportedCache: (prev?.reportedCache ?? false) || num(usage.cacheRead) + num(usage.cacheWrite) > 0,
					promptChanged: false,
				};
			}
		}
	} else if (entry.type === "context_edit") {
		if (prev) prev = { ...prev, contextChange: "context-edit" };
	} else if (entry.type === "custom" && entry.customType === CLEARED_RESULTS_ENTRY && clearingBrokeCache(entry.data)) {
		if (prev) prev = { ...prev, contextChange: "cleared-results" };
	}
	if (typeof entry.id === "string") stateAfter.set(entry.id, prev);
	return { next: prev, miss };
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

function emptyPrepared(): Prepared {
	const prepared: Prepared = {
		entries: [],
		byId: new Map(),
		requests: [],
		previous: [],
		outcomes: new Map(),
		misses: new Map(),
	};
	preparedCursors.set(prepared, {
		latest: new Map(),
		filed: undefined,
		missStateAfter: new Map(),
	});
	return prepared;
}

/**
 * Extends `base` with newly appended `added` entries in O(added.length), returning a new `Prepared` reference so
 * parse-id change checks see the update without re-walking earlier entries.
 */
export function appendPrepared(base: Prepared, added: Entry[]): Prepared {
	const cursor = preparedCursors.get(base);
	if (!cursor) return prepare([...base.entries, ...added]);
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
		const { miss } = stepMissState(missStateAfter, entry);
		if (message && miss) misses.set(position, miss);
	}

	const next: Prepared = { entries, byId, requests, previous, misses, outcomes };
	preparedCursors.set(next, { latest, filed, missStateAfter });
	// Only the latest generation continues appending; earlier ones fall back to full prepare if ever branched.
	preparedCursors.delete(base);
	return next;
}

export function prepare(entries: Entry[]): Prepared {
	if (entries.length === 0) return emptyPrepared();
	const result = appendPrepared(emptyPrepared(), entries);
	result.entries = entries;
	return result;
}
