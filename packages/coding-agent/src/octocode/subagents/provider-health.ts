import { renderPrompt } from "../../core/prompt-template.ts";
import { randomUUID } from "node:crypto";
import {
	type Api,
	EventStream,
	isCredentialError,
	isModelAccessError,
	isNoFundsError,
	isRateLimitedText,
	isUsageLimitError,
	type Model,
	type Usage,
} from "@octocodeai/octocode-ai";
import { checkCredentialByList } from "@octocodeai/octocode-ai/providers/discovery";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { captureSpend } from "../../core/spend-capture.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { redactSecrets, sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { currentPrice, type ModelRef } from "./model.ts";
import { untilAborted } from "@octocodeai/octocode-common/abort";
import { deadline } from "@octocodeai/octocode-common/deadline";
import { onCredentialChange } from "../../core/model-runtime/credential-operations.ts";
import { defaultRefusalStore, type RefusalStore } from "./provider-refusals.ts";
import { referenceProvider } from "../../core/model-reference.ts";

/**
 * A provider refused the credential or the account: a credential error, or a usage limit, no funds included (the
 * shared classifiers the session retry uses). Narrower than a request refusal: a model-level or request-shape refusal
 * says nothing about the other models of that provider. With no funds (`isNoFundsError`: 402, "Insufficient account
 * funds") the key is fine and every priced model of the provider fails the same way; its free models still run
 * (OpenCode Go: beam-free answered while a paid model said 402).
 */
const credentialRefused = (text: string): boolean =>
	!isModelAccessError(text) && (isCredentialError(text) || isUsageLimitError(text));
/** A known price of zero for input and output; an unknown price is not free. */
const costsNothing = (cost: ModelRef["cost"]): boolean => {
	const rates = currentPrice(cost);
	return rates !== undefined && rates.input + rates.output === 0;
};
const CHECK_TIMEOUT_MS = 20_000;
/**
 * How long a refusal the credential does not cause (a usage limit, missing funds) steers routing away from its
 * provider: limits reset and funds arrive without a credential change. A refused credential stays refused until it
 * changes or a run or check on it succeeds.
 */
const REFUSAL_ROUTING_MS = 15 * 60_000;

export interface ProviderStatus {
	ok: boolean;
	at: number;
	/** `list`: the provider's model list answered (no inference); `check`: a tiny inference request; `run`: a subagent. */
	via: "run" | "check" | "list";
	detail?: string;
}

/** A client error other than a timeout (408) or a rate limit (429): the provider rejected the request itself. */
const CLIENT_ERROR = /\b4(?!08|29)\d\d\b/;

/** A run that spent no token: its first request failed, so its error is about the route, not the task. */
export const spentNothing = (usage: Usage | undefined): boolean =>
	!usage || usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0;

/**
 * A run refused before any token with a client error (an account setting, an unknown or disabled model): the same
 * request to that model fails again, whatever the task.
 */
export const refusedBeforeWork = (error: string, nothingSpent: boolean): boolean =>
	nothingSpent && (CLIENT_ERROR.test(error) || isModelAccessError(error));

const withoutThinking = (model: string) => model.replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/, "");

/**
 * The model a finished run is news about: the one that answered last (`ran`, after a `retry.fallbackModels` switch in
 * the child) rather than the planned route; undefined for a run on this session's model, as {@link ProviderHealth.noteRun} takes it.
 */
export const healthModel = (planned: string | undefined, ran: { model: string } | undefined): string | undefined =>
	planned && (ran?.model ?? planned);

/** Provider error text reaches the model listing: credentials are redacted, nothing is cut. */
const clean = (text: string) => redactSecrets(sanitizeTerminalText(text)).replace(/\s+/g, " ").trim();

/** The provider refused the credential itself (not funds or a limit): only a new credential or a success lifts it. */
const credentialCaused = (status: ProviderStatus | undefined): boolean =>
	status !== undefined && !status.ok && isCredentialError(status.detail ?? "");

/**
 * What this process last learned about each provider's credential; the latest run or check replaces older news. A
 * refusal the credential causes is also kept in `store` for the next start, while that credential is the one stored.
 */
export class ProviderHealth {
	private readonly status = new Map<string, ProviderStatus>();
	/** `provider/id` of models that refused a run before any token, and when. */
	private readonly models = new Map<string, number>();
	private readonly store: RefusalStore | undefined;
	private loaded = false;
	private readonly checking = new Map<string, AbortController>();

	/** A replacement probe, credential change or newer run makes a pending check obsolete. */
	beginCheck(provider: string) {
		const check = new AbortController();
		const prior = this.checking.get(provider);
		this.checking.set(provider, check);
		prior?.abort();
		return {
			signal: check.signal,
			finish: () => {
				if (this.checking.get(provider) === check) this.checking.delete(provider);
			},
		};
	}

	constructor(store?: RefusalStore) {
		this.store = store;
	}

	/** Reads the saved refusals once, before the first question: a record made in this process stays newer. */
	private load(): void {
		if (this.loaded) return;
		this.loaded = true;
		for (const [provider, saved] of this.store?.load() ?? [])
			if (!this.status.has(provider)) this.status.set(provider, { ok: false, ...saved });
	}

	/** Records the news about a provider; a credential refusal is saved for the next start, other news forgets it. */
	private record(provider: string, status: ProviderStatus): void {
		this.load();
		if (status.via === "run") this.checking.get(provider)?.abort();
		this.status.set(provider, status);
		const via = status.via === "list" ? undefined : status.via;
		this.store?.save(
			provider,
			credentialCaused(status) && via && status.detail ? { at: status.at, via, detail: status.detail } : undefined,
		);
	}

	/** The provider's credential changed (sign-in, sign-out, a new key): what was learned about the old one is void. */
	credentialChanged(provider: string): void {
		this.load();
		this.checking.get(provider)?.abort();
		this.status.delete(provider);
		for (const ref of this.models.keys()) if (ref.startsWith(`${provider}/`)) this.models.delete(ref);
		this.store?.save(provider, undefined);
	}

	/**
	 * A finished subagent run on `model` ("provider/id[:level]"; undefined when it ran on this session's model): success
	 * clears a refusal, a credential refusal marks the provider, a client error before any token (`nothingSpent`) marks
	 * the model, other failures say nothing.
	 */
	noteRun(model: string | undefined, error?: string, nothingSpent = false): void {
		const provider = referenceProvider(model);
		if (!model || !provider) return;
		const ref = withoutThinking(model);
		if (!error) {
			this.record(provider, { ok: true, at: Date.now(), via: "run" });
			this.models.delete(ref);
		} else if (credentialRefused(error))
			this.record(provider, { ok: false, at: Date.now(), via: "run", detail: clean(error) });
		else if (refusedBeforeWork(error, nothingSpent)) this.models.set(ref, Date.now());
	}

	/** A live check: any failure counts, since the request was the smallest one the provider accepts. */
	noteCheck(provider: string, error?: string, via: "check" | "list" = "check"): void {
		this.load();
		// A failure that says nothing about the credential (a timeout) does not lift a refusal the credential caused.
		if (error && !credentialRefused(error) && credentialCaused(this.status.get(provider))) return;
		this.record(provider, {
			ok: !error,
			at: Date.now(),
			via,
			...(error ? { detail: clean(error) } : {}),
		});
	}

	get(provider: string): ProviderStatus | undefined {
		this.load();
		return this.status.get(provider);
	}

	/**
	 * Whether, in the last `REFUSAL_ROUTING_MS`, model `id` of `provider` refused a run before any token, or (unless
	 * `proven`: the parent's own provider, whose session proves it) `provider` refused its account (a usage limit, funds:
	 * in the last `REFUSAL_ROUTING_MS`) or its credential (until it changes or a run or check succeeds; a timeout or
	 * other failure does not count): routing then prefers other models (`usableModels`).
	 */
	refused(provider: string, id?: string, proven = false, cost?: ModelRef["cost"]): boolean {
		this.load();
		const at = id === undefined ? undefined : this.models.get(`${provider}/${id}`);
		if (at !== undefined && Date.now() - at < REFUSAL_ROUTING_MS) return true;
		if (proven) return false;
		const status = this.status.get(provider);
		if (status === undefined || status.ok) return false;
		if (!credentialCaused(status) && Date.now() - status.at >= REFUSAL_ROUTING_MS) return false;
		const detail = status.detail ?? "";
		// Missing funds stop only what costs money: a model priced at zero (`cost` given and free) still routes.
		if (isNoFundsError(detail) && !isCredentialError(detail) && costsNothing(cost)) return false;
		return credentialRefused(detail);
	}
}

/** The process-wide record the model listing reads and subagent runs update. */
export const providerHealth = new ProviderHealth(defaultRefusalStore());
onCredentialChange((provider) => providerHealth.credentialChanged(provider));

/** One line about a provider's credential for the model listing; empty when nothing is known. */
export function describeHealth(status: ProviderStatus | undefined): string {
	if (!status) return "";
	const when = new Date(status.at).toTimeString().slice(0, 5);
	const source = status.via === "list" ? "model list" : status.via === "check" ? "check" : "subagent run";
	if (status.ok && status.via === "list") return ` ✓ credential accepted (${source}, ${when}; credit not tested)`;
	if (status.ok) return ` ✓ credential worked (${source}, ${when})`;
	const detail = status.detail ?? "";
	const modelAccess = isModelAccessError(detail);
	const billing = !modelAccess && isNoFundsError(detail);
	const limited = !modelAccess && !billing && !isCredentialError(detail) && isUsageLimitError(detail);
	const refused = billing || limited || credentialRefused(detail);
	// A throttle (the shared classifier's rate limit) is not a broken provider: it clears by waiting.
	if (!refused && isRateLimitedText(detail))
		return ` ⚠ rate limited (${source}, ${when}): ${detail} — wait, then check again`;
	const label = billing
		? "out of funds"
		: limited
			? "usage limit reached"
			: refused
				? "credential refused"
				: "check failed";
	const fix = billing
		? " — add funds or a plan with the provider"
		: limited
			? " — wait for the limit to reset or use another provider"
			: refused
				? " — fix with /providers"
				: "";
	return ` ✗ ${label} (${source}, ${when}): ${status.detail ?? "no detail"}${fix}`;
}

/**
 * Models a check tries per provider before it gives up: one model may be refused for itself (an account opt-in, a
 * retired id). Five, because the cheapest models of a gateway catalog are often opt-in or retired ones (OpenCode Go:
 * two contributor models and a deprecated one before the first that answered).
 */
const CHECK_CANDIDATES = 5;

/**
 * Each provider's models in the order a check tries them: this session's model for its own provider first, then the
 * cheapest priced ones; at most `limit` per provider.
 */
export function checkCandidates(
	available: readonly Model<Api>[],
	parent: ModelRef | undefined,
	limit = CHECK_CANDIDATES,
): Model<Api>[][] {
	const price = (model: Model<Api>) => {
		const rates = currentPrice(model.cost);
		return rates && rates.input + rates.output > 0 ? 3 * rates.input + rates.output : Infinity;
	};
	const rank = (model: Model<Api>) =>
		parent?.provider === model.provider && parent.id === model.id ? -1 : price(model);
	const byProvider = new Map<string, Model<Api>[]>();
	for (const model of available) {
		const group = byProvider.get(model.provider);
		if (group) group.push(model);
		else byProvider.set(model.provider, [model]);
	}
	// Unpriced models rank Infinity; compare rather than subtract so two of them do not yield NaN.
	const order = (a: Model<Api>, b: Model<Api>) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0);
	return [...byProvider.values()].map((models) => models.sort(order).slice(0, limit));
}

type CheckRegistry = Pick<ModelRegistry, "streamSimple"> &
	Partial<Pick<ModelRegistry, "getProvider" | "getProviderAuth">>;

/** A refusal a model list cannot disprove: listing models works without credit or quota. */
const billingRefused = (detail: string): boolean => isUsageLimitError(detail) || /quota/i.test(detail);

/**
 * Whether the provider's own model list accepted the credential, without an inference request. Only a success counts:
 * a failed list may be the route, not the key (Anthropic OAuth and federated tokens are not list credentials, custom
 * endpoints may lack the route), so the caller confirms failures with a request. Auth resolution is bounded by `signal`.
 */
async function listAccepted(registry: CheckRegistry, providerId: string, signal: AbortSignal): Promise<boolean> {
	const provider = registry.getProvider?.(providerId);
	if (!provider || !registry.getProviderAuth) return false;
	const resolved = await registry.getProviderAuth(providerId);
	signal.throwIfAborted();
	if (!resolved) return false;
	const listed = await checkCredentialByList(provider, resolved.auth, {
		signal,
		credentialSource: resolved.source,
	});
	return listed?.ok === true;
}

/**
 * One tiny request; the provider's error text, or undefined when it answered. No session entry carries it, so with the
 * workspace's `cwd` what it spent goes to `/usage` (`captureSpend`), answered or refused.
 */
async function tinyRequest(
	registry: CheckRegistry,
	model: Model<Api>,
	signal: AbortSignal,
	cwd: string,
): Promise<string | undefined> {
	try {
		const reply = await EventStream.resultOnly(
			registry.streamSimple(
				model,
				{
					messages: [{ role: "user", content: renderPrompt("workflows/credential-check.md"), timestamp: Date.now() }],
				},
				// Session-routed providers refuse a request without a session: OpenCode requires `x-opencode-session`.
				{ maxTokens: 64, signal, sessionId: `credential-check-${randomUUID()}` },
			),
		);
		captureSpend({ cwd, kind: "provider_check", provider: model.provider, model: model.id, usage: reply.usage });
		if (reply.stopReason === "error" || reply.stopReason === "aborted")
			return reply.errorMessage ?? `the request ended: ${reply.stopReason}`;
		return undefined;
	} catch (caught) {
		return errorMessage(caught);
	}
}

/**
 * Check each provider and record whether it answered: by its model list where the provider has one, otherwise with one
 * tiny request. An entry may list several models of one provider: a refusal that is not about the credential tries the
 * next, since one model can be closed to an account that others serve; a rate limit stops there, since every model of
 * the provider shares the throttled key. Providers run in parallel with a 20 s bound each; results of a check the caller
 * cancelled are not recorded. `cwd` is the workspace the check runs for: its requests' spend is filed under it.
 */
export async function checkProviders(
	registry: CheckRegistry,
	entries: readonly (Model<Api> | readonly Model<Api>[])[],
	health: ProviderHealth,
	signal: AbortSignal | undefined,
	cwd: string,
): Promise<void> {
	signal?.throwIfAborted();
	await Promise.all(
		entries.map(async (entry) => {
			const candidates: readonly Model<Api>[] = Array.isArray(entry) ? entry : [entry as Model<Api>];
			const model = candidates[0];
			if (!model) return;
			const probe = health.beginCheck(model.provider);
			const limit = deadline(CHECK_TIMEOUT_MS, signal ? AbortSignal.any([signal, probe.signal]) : probe.signal);
			const bounded = limit.signal;
			try {
				const accepted = await untilAborted(
					listAccepted(registry, model.provider, bounded).catch(() => false),
					bounded,
				);
				bounded.throwIfAborted();
				if (accepted) {
					const known = health.get(model.provider);
					// A listed key may still lack credit: keep a run's billing refusal until a run succeeds.
					if (!(known && !known.ok && known.via === "run" && known.detail && billingRefused(known.detail)))
						health.noteCheck(model.provider, undefined, "list");
					return;
				}
				let error: string | undefined;
				for (const candidate of candidates) {
					bounded.throwIfAborted();
					const refused = await untilAborted(tinyRequest(registry, candidate, bounded, cwd), bounded);
					error = refused && candidates.length > 1 ? `${candidate.id}: ${refused}` : refused;
					if (!refused || credentialRefused(refused) || isRateLimitedText(refused)) break;
				}
				bounded.throwIfAborted();
				health.noteCheck(model.provider, error);
			} catch (error) {
				if (!bounded.aborted || error !== bounded.reason) throw error;
				if (!probe.signal.aborted && !signal?.aborted)
					health.noteCheck(model.provider, `no answer within ${CHECK_TIMEOUT_MS / 1000} s`);
			} finally {
				limit.clear();
				probe.finish();
			}
		}),
	);
	signal?.throwIfAborted();
}
