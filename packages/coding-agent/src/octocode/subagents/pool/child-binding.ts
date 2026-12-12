import type { Api, Model } from "@octocodeai/octocode-ai";
import type { ChildRunBinding, RuntimeRunResult, RuntimeStartExtras } from "../../../core/rust-core/child-run.ts";
import type { SharedRuntime } from "../../../core/rust-core/shared-runtime.ts";
import type { ChildRun } from "../process/run-phase.ts";
import type { ChildSession } from "../process/session.ts";
import { readCacheFacts, writeCacheFacts } from "./cache-facts.ts";
import type { ChildRunInputs, RustCacheFacts } from "./rust-pool-types.ts";

/**
 * What the pool tells the runtime about each run of one child session: the lane, the prompt-cache key and lifetime its
 * cache ledger needs, the facts a resumed run continues from, and the wait for a sibling's cache entry. It also keeps
 * what the runtime reports back: the cache facts of the child, saved beside its conversation after every run. A child's
 * later runs (a question for its outcome, a message after it settled) continue the ledger entry of the one before.
 */
export class ChildRuns implements ChildRunBinding {
	readonly runtime: SharedRuntime;
	readonly #agentId: string;
	readonly #session: ChildSession;
	#inputs: ((model: Model<Api>) => ChildRunInputs) | undefined;
	#model: () => Model<Api> | undefined = () => undefined;
	#facts: RustCacheFacts | undefined;
	#runId: string | undefined;
	#starts = 0;

	constructor(
		runtime: SharedRuntime,
		run: Pick<ChildRun, "identity">,
		session: ChildSession,
		inputs: (model: Model<Api>) => ChildRunInputs,
	) {
		this.runtime = runtime;
		this.#agentId = run.identity.id;
		this.#session = session;
		this.#inputs = inputs;
		// A resumed child continues the ledger entry its earlier run saved.
		this.#facts = readCacheFacts(session);
	}

	/** Where the model the child's session chose is read from, once the session exists. */
	bindModel(model: () => Model<Api> | undefined): void {
		this.#model = model;
	}

	// Worker async contexts may outlive their creator. Drop both closures that capture
	// the child session and its parent once the host finishes, including failed starts.
	dispose(): void {
		this.#inputs = undefined;
		this.#model = () => undefined;
	}

	start(): RuntimeStartExtras {
		if (!this.#inputs) throw new Error(`Subagent ${this.#agentId} has already finished.`);
		const model = this.#model();
		if (!model) throw new Error(`Subagent ${this.#agentId} has no model: its session chose none.`);
		const inputs = this.#inputs(model);
		const first = (this.#starts += 1) === 1;
		const { promptCacheKey, cacheRetention } = inputs.endpoint;
		const cache = {
			...(inputs.cacheLifetimeMs !== undefined ? { lifetimeMs: inputs.cacheLifetimeMs } : {}),
			...(this.#facts ? { prior: this.#facts } : {}),
		};
		return {
			lane: "subagent",
			agentId: this.#agentId,
			...(promptCacheKey ? { promptCacheKey } : {}),
			...(cacheRetention ? { cacheRetention } : {}),
			...(Object.keys(cache).length > 0 ? { cache } : {}),
			// Only the first request of the child waits for a sibling's entry.
			...(first && inputs.prefixStagger ? { prefixStagger: inputs.prefixStagger } : {}),
			...(inputs.texts ? { texts: inputs.texts } : {}),
		};
	}

	claimed(runId: string): void {
		this.#runId = runId;
	}

	ended(runId: string, result: RuntimeRunResult | undefined): void {
		if (this.#runId === runId) this.#runId = undefined;
		if (!result?.cache) return;
		this.#facts = result.cache;
		// A failed save drops the earlier record (see `writeCacheFacts`): the agent lists as unknown, never stale.
		writeCacheFacts(this.#session, result.cache);
	}

	/** The child's ledger entry: what the replies of its run in progress reported so far, else what its last run settled with. */
	cacheFacts(): RustCacheFacts | undefined {
		const line = this.#runId ? this.runtime.handle?.cacheFacts(this.#runId) : undefined;
		return line ? (JSON.parse(line) as RustCacheFacts) : this.#facts;
	}
}
