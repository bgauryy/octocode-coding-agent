import { cacheForm, canonicalize, hashOf, type CapturedRequest, type Trace, type Usage } from "./trace.ts";

export const DEFAULT_CHARS_PER_TOKEN = 4;

/** One gateway owns its simulated cache. Index only completed prefixes, with no per-turn history scan.
 * Receipts are estimates, never billed usage. A branch can continue any unexpired prefix. */
export class SimulatedCache {
	private readonly expires = new Map<string, number>();
	private readonly ttlMs: number;
	private readonly clock: () => number;
	constructor(ttlMs = Infinity, clock: () => number = Date.now) {
		this.ttlMs = ttlMs;
		this.clock = clock;
		if (!(ttlMs >= 0)) throw new Error("cacheTtlMs must be nonnegative");
	}
	start(req: CapturedRequest, rawTools: unknown, charsPerToken: number) {
		const now = this.clock();
		// Entries are ordered by commit time. Refreshes move to the end.
		for (const [prefix, expiry] of this.expires) {
			if (expiry > now) break;
			this.expires.delete(prefix);
		}
		const tools = canonicalize(rawTools ?? [], { raw: true });
		const route = (req.raw as { prompt_cache_key?: unknown } | undefined)?.prompt_cache_key;
		let key = hashOf(JSON.stringify([req.agent, req.span, req.model, route, tools]));
		let total = tools.length,
			best = 0;
		const prefixes: string[] = [];
		for (const message of req.messages) {
			const part = canonicalize(cacheForm(message), { raw: true });
			total += part.length;
			key = hashOf(key + part);
			prefixes.push(key);
			if ((this.expires.get(key) ?? -Infinity) > now) best = total;
		}
		const est = (chars: number) => Math.ceil(chars / charsPerToken);
		return {
			usage: (completion: string): Usage => ({
				promptTokens: est(total),
				cachedTokens: est(best),
				completionTokens: est(completion.length),
				estimated: true,
			}),
			commit: () => {
				const expiry = this.clock() + this.ttlMs;
				for (const prefix of prefixes) {
					if ((this.expires.get(prefix) ?? -Infinity) >= expiry) continue;
					this.expires.delete(prefix);
					this.expires.set(prefix, expiry);
				}
			},
		};
	}
}

/** Offline replay of an already populated trace, without transport timing information. */
export function simulateUsage(
	trace: Trace,
	req: CapturedRequest,
	rawTools: unknown,
	completion: string,
	charsPerToken: number,
): Usage {
	const cache = new SimulatedCache();
	for (const prev of trace.requests) {
		if (prev.index < req.index && prev.usage)
			cache.start(prev, (prev.raw as { tools?: unknown })?.tools, charsPerToken).commit();
	}
	return cache.start(req, rawTools, charsPerToken).usage(completion);
}
