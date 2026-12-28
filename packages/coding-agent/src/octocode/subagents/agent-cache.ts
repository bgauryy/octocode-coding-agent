import fs from "node:fs";
import path from "node:path";
import { activeRates } from "@octocodeai/octocode-ai";
import { renderPrompt } from "../../core/prompt-template.ts";
import type { SessionChild } from "../child-sessions/session-children.ts";
import { formatCost, formatSpan, formatTokens } from "../shared/format.ts";
import type { ModelLookup } from "../shared/util.ts";
import { cacheStateOf, readCacheFacts, readCacheFactsIn } from "./pool/cache-facts.ts";
import { childSession } from "./process/session.ts";
import type { RustCacheFacts, RustCacheState } from "./pool/rust-pool-types.ts";

/** What an agent's prompt cache is worth now: the runtime's state for it and the follow-up's input cost, when prices are known. */
export interface CacheView {
	readonly state: RustCacheState;
	/** Input cost of one follow-up that reads the cached prefix, as shown; absent when the catalog has no price. */
	readonly warmCost?: string;
	/** Input cost of one follow-up that rewrites the prefix; absent with `warmCost`. */
	readonly coldCost?: string;
}

/**
 * The input cost of one follow-up over the cached prefix, warm (read) and cold (rewritten), from the model's catalog
 * prices. A model the catalog does not know or one with no input price gives none: an unpriced model must not read as free.
 */
function followUpCost(facts: RustCacheFacts, prefix: number, find: ModelLookup | undefined, now: number) {
	const cost = find?.(facts.provider, facts.model)?.cost;
	if (!cost || prefix <= 0) return {};
	const rates = activeRates(cost, now);
	if (!(rates.input > 0) || !(rates.cacheRead > 0)) return {};
	const dollars = (perMillion: number) => formatCost({ cost: (prefix * perMillion) / 1_000_000, unpriced: false });
	return {
		warmCost: dollars(rates.cacheRead),
		coldCost: dollars(rates.cacheWrite > 0 ? rates.cacheWrite : rates.input),
	};
}

/** The cache view of `facts` at `now`; undefined without facts or without the runtime's addon (the rule lives there). */
export function cacheView(facts: RustCacheFacts | undefined, now: number, find?: ModelLookup): CacheView | undefined {
	if (!facts) return undefined;
	const state = cacheStateOf(facts, now);
	if (!state) return undefined;
	const prices = state.state === "unknown" ? {} : followUpCost(facts, state.cachedPrefixTokens, find, now);
	return { state, ...prices };
}

/** `prompt cache warm for 3m30s, last prompt 41k tokens …`: one line of the view, for a report and for `coordinate`. */
function cacheText(view: CacheView | undefined): string {
	const state = view?.state;
	return renderPrompt("notices/subagents/cache-state.md", {
		warm: state?.state === "warm",
		cold: state?.state === "cold",
		unknown: state === undefined || state.state === "unknown",
		left: formatSpan(state?.remainingMs ?? 0),
		tokens:
			state && state.state !== "unknown" && state.cachedPrefixTokens > 0 ? formatTokens(state.cachedPrefixTokens) : "",
		estimate: view?.warmCost !== undefined,
		warmCost: view?.warmCost ?? "",
		coldCost: view?.coldCost ?? "",
	});
}

/** The follow-up line of a report about a finished run: its saved cache facts as `cacheText` shows them; empty when none were saved. */
export function savedCacheText(
	identity: Parameters<typeof childSession>[0],
	find?: ModelLookup,
	now = Date.now(),
): string {
	let facts: RustCacheFacts | undefined;
	try {
		facts = readCacheFacts(childSession(identity));
	} catch {
		// A run with nowhere to save its conversation has no facts either.
		return "";
	}
	return facts ? cacheText(cacheView(facts, now, find)) : "";
}

/** How many finished, resumable agents `agentCacheText` lists (the most recent); older and unusable ones are counted. */
const MAX_FINISHED_LISTED = 10;

/** What the listing needs of the session's agents; every source is read when `agentCacheText` runs. */
export interface AgentCacheSources {
	/** The ids of the agents running now. */
	running: () => readonly string[];
	/** The agents whose follow-up window is open: the folder their conversation is saved in, and when the window closes. */
	lingering: () => readonly { id: string; folder: string; until: number }[];
	/** The agents the session recorded (`sessionChildren`). */
	children: () => readonly SessionChild[];
	/** The runtime's ledger entry of a running agent. */
	live: (id: string) => RustCacheFacts | undefined;
	find?: ModelLookup;
}

/** Whether a finished child's saved conversation can be continued by a message: a runner's or an isolated child's cannot. */
function resumable(child: SessionChild): boolean {
	if (child.isolated || child.runner || child.startupFailed || !child.transcript) return false;
	try {
		return fs.statSync(child.transcript).isFile();
	} catch {
		return false;
	}
}

/** How the listing sees an agent: running, lingering (its follow-up window is open), finished and resumable, or finished and gone. */
type Lifecycle = "running" | "lingering" | "finished" | "gone";

/** One agent the session started, with the cache view of its saved or live facts (none for a gone agent or one without facts). */
export interface AgentCacheRow {
	readonly id: string;
	readonly lifecycle: Lifecycle;
	/** How long a lingering agent stays reachable, in milliseconds. */
	readonly windowMs?: number;
	readonly view?: CacheView;
}

/** The agents this session started: running, lingering, and finished ones, each with its lifecycle and cache view at `now`. */
export function agentCacheRows(sources: AgentCacheSources, now = Date.now()): AgentCacheRow[] {
	return collectAgents(sources, now).rows;
}

/** A bounded listing counts hidden children without opening their transcripts or ledgers. */
function collectAgents(sources: AgentCacheSources, now: number, limit?: number) {
	const viewOf = (facts: RustCacheFacts | undefined) => cacheView(facts, now, sources.find);
	const rows: AgentCacheRow[] = [];
	const seen = new Set<string>();
	for (const id of sources.running()) {
		seen.add(id);
		rows.push({ id, lifecycle: "running", view: viewOf(sources.live(id)) });
	}
	for (const { id, folder, until } of sources.lingering()) {
		if (seen.has(id) || until <= now) continue;
		seen.add(id);
		rows.push({ id, lifecycle: "lingering", windowMs: until - now, view: viewOf(readCacheFactsIn(folder)) });
	}
	// Deduplicate in session order before selecting the newest resumable children.
	const children = sources.children().filter((child) => {
		if (seen.has(child.id) || !child.status || child.status === "background") return false;
		seen.add(child.id);
		return true;
	});
	const finished: AgentCacheRow[] = [];
	for (const child of children.reverse()) {
		if (limit !== undefined && finished.length >= limit) break;
		if (!child.transcript || !resumable(child)) {
			if (limit === undefined) finished.push({ id: child.id, lifecycle: "gone" });
			continue;
		}
		finished.push({
			id: child.id,
			lifecycle: "finished",
			view: viewOf(readCacheFactsIn(path.dirname(child.transcript))),
		});
	}
	return { rows: rows.concat(finished.reverse()), hidden: children.length - finished.length };
}

/**
 * `coordinate list`'s block for the agents this session started: each with its lifecycle and, when it can be continued,
 * its prompt cache state with the time left, the cached prefix and the cost of a follow-up. Empty when there is none.
 */
export function agentCacheText(sources: AgentCacheSources, now = Date.now()): string {
	const { rows: visible, hidden } = collectAgents(sources, now, MAX_FINISHED_LISTED);
	const rows = visible.map((row) =>
		renderPrompt("tools/coordinate/agent-cache.md", {
			id: row.id,
			running: row.lifecycle === "running",
			lingering: row.lifecycle === "lingering",
			finished: row.lifecycle === "finished",
			window: formatSpan(row.windowMs ?? 0),
			cache: cacheText(row.view),
		}),
	);
	return rows.length || hidden
		? renderPrompt("tools/coordinate/agent-cache-list.md", {
				rows: rows.join("\n"),
				hasRows: rows.length > 0,
				hidden,
			})
		: "";
}
