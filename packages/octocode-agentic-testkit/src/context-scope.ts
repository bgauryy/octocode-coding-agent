import type { CapturedRequest, Trace } from "./trace.ts";

/** Agent names can recur in independent sessions; both identities define a context chain. */
export const contextKey = (value: { agent: string; span: string }): string => JSON.stringify([value.agent, value.span]);

export function requestChains(trace: Trace): CapturedRequest[][] {
	const chains = new Map<string, CapturedRequest[]>();
	for (const request of trace.requests) {
		const key = contextKey(request);
		const chain = chains.get(key);
		if (chain) chain.push(request);
		else chains.set(key, [request]);
	}
	return [...chains.values()];
}
