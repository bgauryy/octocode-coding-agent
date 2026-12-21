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
import { changesInTree } from "./worktree-merge.ts";

/**
 * Keeps the footer's subagent tally (`shared/agent-tally.ts`): how each child ended and which isolated results wait on
 * `refs/octocode/<id>`. Only finished ("done") children of this session count toward `ready to merge`. A child that
 * ends with its result saved is announced once, with the command that merges or discards it; a result already waiting
 * when the session started or announced before is not said again.
 */
export class MergeReady {
	private readonly store: AgentTallyStore;
	private readonly session: () => FeatureContext | undefined;
	private readonly announced = new Set<string>();
	private readonly finishedDone = new Set<string>();

	constructor(store: AgentTallyStore, session: () => FeatureContext | undefined) {
		this.store = store;
		this.session = session;
	}

	/** A session started: reset this session's tally and never preload orphan refs from prior sessions into the footer. */
	async start(): Promise<void> {
		this.announced.clear();
		this.finishedDone.clear();
		this.store.setState({ ended: new Map() });
		setMergeReady(this.store, []);
		try {
			for (const id of await this.refs()) this.announced.add(id);
		} catch {
			// Startup ref scan is best-effort: never fail session start or reject unhandled.
		}
	}

	/** Child `id` ended with `outcome`: counts it, updates merge-ready for finished children, then announces its saved result. */
	async ended(id: string, outcome: string | undefined): Promise<void> {
		try {
			const result = agentResult(outcome);
			noteAgentResult(this.store, id, outcome);
			if (result === "done") this.finishedDone.add(id);
			else this.finishedDone.delete(id);
			const refs = await this.refs();
			setMergeReady(
				this.store,
				refs.filter((r) => this.finishedDone.has(r)),
			);
			if (!refs.includes(id) || this.announced.has(id)) return;
			this.announced.add(id);
			const ctx = this.session();
			if (!ctx?.hasUI) return;
			try {
				notify(ctx.ui, mergeReadyNotice(id, result), result === "done" ? "info" : "warning");
			} catch (error) {
				if (!isStaleSessionError(error)) throw error;
			}
		} catch {
			// Guard fire-and-forget callers from unhandled rejections on transient git/UI failures.
		}
	}

	/** After `/agents merge` or `/agents discard`: a result that left the list may be saved again by a resumed child. */
	async refresh(): Promise<void> {
		try {
			const refs = await this.refs();
			for (const id of this.announced) if (!refs.includes(id)) this.announced.delete(id);
			for (const id of this.finishedDone) if (!refs.includes(id)) this.finishedDone.delete(id);
			setMergeReady(
				this.store,
				refs.filter((r) => this.finishedDone.has(r)),
			);
		} catch {
			// Best-effort refresh after merge/discard.
		}
	}

	private async refs(): Promise<string[]> {
		const ctx = this.session();
		if (!ctx) return [];
		const pending = await pendingRefs(ctx.cwd);
		const checks = await Promise.all(pending.map(async (id) => ({ id, applied: await changesInTree(ctx.cwd, id) })));
		return checks.filter((entry) => !entry.applied).map((entry) => entry.id);
	}
}
