/**
 * The shape of one provider request's trace (`RequestTrace`): its layers in wire order, how it asked for caching and its
 * throughput measurements, with no prompt or response text. `describePayloadLayers` builds the layers; the types live
 * here so messages can carry a trace without importing the describers.
 */

export interface RequestLayer {
	/** `tools`: the whole tool list; `system`: one system or developer block; `message`: one conversation item. */
	kind: "tools" | "system" | "message";
	role?: string;
	/** Position inside its section of the payload (system block, message or input item). */
	index?: number;
	/** Length of the layer's JSON wire form, without cache markers. */
	chars: number;
	/** 16 hex characters over the layer's JSON without cache markers, keys in payload order. */
	hash: string;
	/** The adapter marked this layer as the end of a cacheable prefix. */
	breakpoint?: boolean;
	/**
	 * The lifetime that breakpoint asked for (`5m`, `1h`, `30m`, `12h`), the provider's default when the marker names
	 * none. Each breakpoint keeps its own: a request with long instructions and short history marks both tiers.
	 */
	ttl?: string;
	/**
	 * The session entry this layer was built from (`message:<entry id>`), stamped by the host that holds the entries
	 * and only where it can show the layer is that entry's message unchanged. Absent: identity unknown.
	 */
	entryKey?: string;
}

export type RequestPriority = "foreground" | "subagent" | "compaction" | "background";

/** Admission and usage measurements for one logical provider request; no prompt or response text. */
export interface RequestThroughput {
	model: string;
	/** Bedrock Region parsed from the runtime endpoint or credential environment. */
	region?: string;
	priority: RequestPriority;
	/** Total time spent waiting for token/RPM admission, excluding the separate provider cool-down. */
	gateWaitMs: number;
	/** Output limit read from the final wire payload when the API exposes it. */
	maxTokens?: number;
	estimatedInputTokens: number;
	/** Provider admission charge: estimated uncached input plus maxTokens. */
	estimatedAdmissionTokens: number;
	/** Tokens the local final-TPM gate holds until the response reconciles it: estimated input plus maxTokens times output burndown. */
	reservedTokens?: number;
	actualInputTokens?: number;
	actualOutputTokens?: number;
	actualCacheReadTokens?: number;
	actualCacheWriteTokens?: number;
	/** Reconciled final TPM charge; cache reads are excluded and output includes model burndown. */
	actualTokens?: number;
	/** Shared adaptive capacity in force at admission, from 0.1 to 1. */
	adaptiveScale?: number;
	/** Upstream response/request identifier, captured in particular for HTTP 429 correlation. */
	requestId?: string;
	/** A deferrable request was not sent to preserve foreground capacity. */
	shed?: boolean;
}

export interface RequestTrace {
	/** In wire order: tools, system, then conversation. */
	layers: RequestLayer[];
	/** Throughput measurements are filled at admission and completed by the response observer. */
	throughput?: RequestThroughput;
	/**
	 * How the request asked for caching, e.g. `ephemeral`, `ephemeral-1h`, `default-1h` (Bedrock), `key`, `key+24h`,
	 * `key+12h+breakpoint-12h` (OpenAI explicit mode) or `explicit` (explicit mode without breakpoints: no caching).
	 * A marker's TTL here is the first marker's; each breakpoint's own is on its layer (`RequestLayer.ttl`).
	 */
	cacheMode?: string;
}
