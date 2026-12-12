import type { FeatureContext } from "../../core/features/index.ts";
import {
	type AgentTallyStore,
	agentResult,
	mergeReadyNotice,
	noteAgentResult,
	setMergeReady,
} from "../shared/agent-tally.ts";
import { notify } from "../shared/commands.ts";
import { isStaleSessionError } from "../shared/util.ts";
import { pendingRefs } from "./worktree.ts";

/**
 * Keeps the footer's subagent tally (`shared/agent-tally.ts`): how each child ended and which isolated results wait on
 * `refs/octocode/<id>`. A child that ends with its result saved is announced once, with the command that merges it; a
 * result already waiting when the session started or announced before is not said again.
 */
export class MergeReady {
	private readonly store: AgentTallyStore;
	private readonly session: () => FeatureContext | undefined;
	private readonly announced = new Set<string>();

	constructor(store: AgentTallyStore, session: () => FeatureContext | undefined) {
		this.store = store;
		this.session = session;
	}

	/** A session started: the results already waiting are known, not news; a new session counts its own children. */
	async start(): Promise<void> {
		this.announced.clear();
		this.store.setState({ ended: new Map() });
		for (const id of await this.refs()) this.announced.add(id);
		setMergeReady(this.store, [...this.announced]);
	}

	/** Child `id` ended with `outcome`: counts it, then announces its saved result. */
	async ended(id: string, outcome: string | undefined): Promise<void> {
		noteAgentResult(this.store, id, outcome);
		const refs = await this.refs();
		setMergeReady(this.store, refs);
		if (!refs.includes(id) || this.announced.has(id)) return;
		this.announced.add(id);
		const ctx = this.session();
		if (!ctx?.hasUI) return;
		try {
			notify(
				ctx.ui,
				mergeReadyNotice(id, agentResult(outcome)),
				agentResult(outcome) === "failed" ? "warning" : "info",
			);
		} catch (error) {
			if (!isStaleSessionError(error)) throw error;
		}
	}

	/** After `/agents merge` or `/agents discard`: a result that left the list may be saved again by a resumed child. */
	async refresh(): Promise<void> {
		const refs = await this.refs();
		for (const id of this.announced) if (!refs.includes(id)) this.announced.delete(id);
		setMergeReady(this.store, refs);
	}

	private async refs(): Promise<string[]> {
		const ctx = this.session();
		return ctx ? pendingRefs(ctx.cwd) : [];
	}
}
