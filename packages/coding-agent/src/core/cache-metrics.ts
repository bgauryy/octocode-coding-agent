import type { Usage } from "@octocodeai/octocode-ai";
import type { SessionEntry } from "./session-manager.ts";
import { customMessageUsage } from "./usage-totals.ts";

interface CacheUsageMetrics {
	/**
	 * Recorded requests that reported prompt tokens, as the profiler counts them: a reply that failed or was aborted
	 * before the provider counted it reports none and is left out (its cost, if any, still counts). Tool usage may
	 * aggregate child requests.
	 */
	requests: number;
	promptTokens: number;
	cacheRead: number;
	cacheWrite: number;
	/** Token-weighted cache reads / prompt tokens, or null without input usage. */
	hitRate: number | null;
	cost: number;
}

export type CacheMetrics = Record<
	"conversation" | "warming" | "compaction" | "branchSummary" | "tools" | "other",
	CacheUsageMetrics
>;

/** Separate real conversation usage from auxiliary requests so refreshes cannot inflate its hit rate. */
export function computeCacheMetrics(entries: readonly SessionEntry[]): CacheMetrics {
	const empty = (): CacheUsageMetrics => ({
		requests: 0,
		promptTokens: 0,
		cacheRead: 0,
		cacheWrite: 0,
		hitRate: null,
		cost: 0,
	});
	const metrics: CacheMetrics = {
		conversation: empty(),
		warming: empty(),
		compaction: empty(),
		branchSummary: empty(),
		tools: empty(),
		other: empty(),
	};
	const add = (purpose: keyof CacheMetrics, usage: Usage): void => {
		const target = metrics[purpose];
		const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
		if (prompt > 0) target.requests++;
		target.promptTokens += prompt;
		target.cacheRead += usage.cacheRead;
		target.cacheWrite += usage.cacheWrite;
		target.cost += usage.cost.total;
		target.hitRate = target.promptTokens > 0 ? target.cacheRead / target.promptTokens : null;
	};
	for (const entry of entries) {
		if (entry.type === "message") {
			if (entry.message.role === "assistant") add("conversation", entry.message.usage);
			else if (entry.message.role === "toolResult" && entry.message.usage) add("tools", entry.message.usage);
		} else if (entry.type === "usage") {
			add(
				entry.kind === "cache_warm" ? "warming" : entry.kind === "compaction_attempt" ? "compaction" : "other",
				entry.usage,
			);
		} else if (entry.type === "compaction" && entry.usage) add("compaction", entry.usage);
		else if (entry.type === "branch_summary" && entry.usage) add("branchSummary", entry.usage);
		else if (entry.type === "custom_message") {
			const usage = customMessageUsage(entry);
			if (usage) add("tools", usage);
		}
	}
	return metrics;
}
