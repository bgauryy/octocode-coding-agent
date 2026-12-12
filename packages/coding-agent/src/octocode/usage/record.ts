import { BACKLOG_ITEM_ENV } from "@octocodeai/octocode-common/env";
import type { ItemUsageRow, UsageDailyRow } from "../../../../db/src/api.ts";
import { recordProblem } from "../../core/diagnostics-log.ts";
import type { FeatureContext, FeatureSetup } from "../../core/features/index.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { installSpendCapture, type SpendCapture } from "../../core/spend-capture.ts";
import { type BillingFacts, entryUsage, judgeBilling } from "../../core/usage-totals.ts";
import { agentDbWriter, sharedAgentDbWriter } from "../../storage/database.ts";
import { workspaceDb } from "../../storage/workspace-database.ts";
import { readWorkspaceIdentity } from "../../storage/workspace.ts";
import { BacklogStore } from "../backlog/store.ts";
import { sessionWorkspace } from "../shared/home/workspace.ts";
import { unpricedModel } from "../shared/util.ts";
import { cachedFocus, type Focus, type Recorder } from "./attribution.ts";
import { ItemUsageBatch, spent, UsageBatch, type UsageRequest } from "./batch.ts";

/** The local calendar day of `at`, `YYYY-MM-DD`: the day `/usage` files a request under. */
export function localDay(at: Date): string {
	const two = (value: number) => String(value).padStart(2, "0");
	return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

type Post = (rows: UsageDailyRow[]) => Promise<void>;
type ItemPost = (rows: ItemUsageRow[]) => Promise<void>;

/** The board a session books its requests to: the attribution inputs and the writer of its file. */
export interface Board extends Recorder {
	post: ItemPost;
}

/** The longest gap between two requests of a session still counted as working time (the rest is waiting). */
export const ACTIVE_GAP_MS = 5 * 60_000;

/**
 * The rows waiting for the database writer: by day, and by item in each board's file. A failed write (a busy or closed
 * writer) keeps them for the next flush and is logged once, until a write succeeds again: a turn never fails for it and no
 * request is lost to it.
 */
class DailyUsage {
	readonly batch = new UsageBatch();
	/** Item rows by board workspace, each with the writer of the file holding that board. */
	readonly items = new Map<string, { post: ItemPost; batch: ItemUsageBatch; writing: number }>();
	private warned = false;
	private readonly post: Post;
	private readonly failed: (error: unknown) => void;

	constructor(post: Post, failed: (error: unknown) => void) {
		this.post = post;
		this.failed = failed;
	}

	itemBatch(workspaceId: string, post: ItemPost): ItemUsageBatch {
		let entry = this.items.get(workspaceId);
		if (!entry) this.items.set(workspaceId, (entry = { post, batch: new ItemUsageBatch(), writing: 0 }));
		return entry.batch;
	}

	private async write<T>(rows: T[], post: (rows: T[]) => Promise<void>, restore: (rows: T[]) => void): Promise<void> {
		if (rows.length === 0) return;
		try {
			await post(rows);
			this.warned = false;
		} catch (error) {
			restore(rows);
			if (this.warned) return;
			this.warned = true;
			this.failed(error);
		}
	}

	async flush(): Promise<void> {
		await this.write(this.batch.take(), this.post, (rows) => this.batch.restore(rows));
		// The board writer captures its session. Release it once no flush can restore rows.
		for (const [key, entry] of this.items) {
			const { post, batch } = entry;
			if (batch.empty) continue;
			entry.writing++;
			try {
				await this.write(batch.take(), post, (rows) => batch.restore(rows));
			} finally {
				entry.writing--;
				if (!entry.writing && batch.empty) this.items.delete(key);
			}
		}
	}
}

/** The process's rows: a later session's flush writes what an earlier one's late requests added. */
let processDaily: DailyUsage | undefined;

/**
 * The `usage_daily` request an appended entry is: a reply, a `usage` entry (a request made outside a reply: a summary
 * attempt, a cache refresh, a side question, a helper call), or the summarizing call a `compaction` or `branch_summary`
 * entry carries, which names no model: it is filed under the model of the session's latest reply (its model at start
 * before one). A subagent's result or report adds nothing: an Octocode child
 * records its own requests in its process, and a runner's turn is recorded where it ran (`captureSpend`).
 */
function requestOf(
	entry: SessionEntry,
	session: { provider: string; id: string } | undefined,
): Omit<UsageRequest, "billing" | "unpriced"> | undefined {
	if (entry.type === "message" && entry.message.role === "assistant") {
		const { provider, model, responseModel, usage } = entry.message;
		return { provider, model: responseModel ?? model, kind: "reply", usage };
	}
	if (entry.type === "usage")
		return { provider: entry.provider, model: entry.model, kind: entry.kind, usage: entry.usage };
	if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage)
		return {
			provider: session?.provider ?? "unknown",
			model: session?.id ?? "unknown",
			kind: entry.type,
			usage: entry.usage,
		};
	return undefined;
}

interface UsageRecordingOptions {
	/** Where a batch of rows goes; the agent database's writer (`usage-daily`) by default, for the whole process. */
	post?: Post;
	/** Told of a failed write, once until one succeeds; the problem log (`/status`) by default. */
	failed?: (error: unknown) => void;
	now?: () => Date;
	/** The board a session books each request to (`workspaceBoard`); without one, nothing is booked to items. */
	board?: (ctx: Pick<FeatureContext, "cwd" | "sessionManager">) => Board;
}

/** Who books requests: whether this process is a subagent, and its team id (the backlog actor of a child). */
export interface BoardActor {
	isSubagent: boolean;
	agentId?: () => string | undefined;
	env?: NodeJS.ProcessEnv;
}

/** The session's board as `openBacklog` finds it, booked as its actor: the session, or a child's team id. */
export function workspaceBoard(ctx: Pick<FeatureContext, "cwd" | "sessionManager">, options: BoardActor): Board {
	const env = options.env ?? process.env;
	const startedFor = (options.isSubagent && env[BACKLOG_ITEM_ENV]?.trim()) || undefined;
	const { agent, workspace } = workspaceDb(startedFor ? sessionWorkspace(ctx.cwd, env) : ctx.cwd, env);
	let file = agent;
	const store = new BacklogStore(
		() => (file.db.isOpen ? file : (file = workspaceDb(workspace, env).agent)),
		workspace.id,
	);
	const session = ctx.sessionManager.getSessionId();
	return {
		store,
		get self() {
			return (options.isSubagent && options.agentId?.()) || session;
		},
		startedFor,
		post: (rows) => agentDbWriter(store.agent).post({ kind: "item-usage", rows }),
	};
}

/**
 * Spend by day (`usage_daily`, read by `/usage`): every model request this process makes, added to its local day's row
 * under its provider, model, kind and billing. The requests come from one place, the session store's append
 * (`core/spend-capture.ts`): a reply, a `usage` entry, a summary, each once, by the process that made it, including a
 * late receipt written to a session this one replaced. Records merged in from another process writing the same session
 * are never counted here. Who paid is what the append stored on the entry. Rows are batched and written through the
 * database writer at the end of each run, a compaction and the session's start and end, so a reply never waits on the
 * database. A session that is not saved records nothing, like the session index. Returns what removes the capture.
 */
export function registerUsageRecording(api: FeatureSetup, options: UsageRecordingOptions = {}): () => void {
	const daily = options.post
		? new DailyUsage(options.post, options.failed ?? ((error) => recordProblem("usage", error)))
		: (processDaily ??= new DailyUsage(
				(rows) => sharedAgentDbWriter().post({ kind: "usage-daily", rows }),
				options.failed ?? ((error) => recordProblem("usage", error)),
			));
	const now = options.now ?? (() => new Date());
	let uninstall = () => {};
	/** The session's model, kept from events so a late append never reads a context the session replaced. */
	let session: { provider: string; id: string } | undefined;
	const openBoard = options.board;
	const capture = (ctx: FeatureContext): SpendCapture => {
		const registry = ctx.modelRegistry;
		const sessionId = ctx.sessionManager.getSessionId();
		const facts = (): BillingFacts => ({
			billingOf: (provider, scope) => registry.getProviderBilling(provider, scope),
			provider: session?.provider,
		});
		/** Opened at the first request; undefined once opening failed (the day rows still record). */
		let board: { board: Board; focus: () => Focus } | null | undefined;
		let lastAt: number | undefined;
		const book = (request: UsageRequest, at: number) => {
			const activeMs = lastAt === undefined ? 0 : Math.max(0, Math.min(at - lastAt, ACTIVE_GAP_MS));
			lastAt = at;
			if (!openBoard) return;
			try {
				if (board === undefined) {
					const opened = openBoard(ctx);
					board = { board: opened, focus: cachedFocus(opened) };
				}
				if (board === null) return;
				const { board: open, focus } = board;
				const key = { workspaceId: open.store.repo, sessionId, agentId: open.self, ...focus() };
				daily.itemBatch(open.store.repo, open.post).add(key, request, at, activeMs);
			} catch (error) {
				// An unreadable board (a foreign or busy file) books nothing to items; the day's row is already counted.
				if (board === undefined) board = null;
				recordProblem("usage", error);
			}
		};
		const add = (cwd: string, request: Omit<UsageRequest, "unpriced">) => {
			const at = now();
			const priced: UsageRequest = {
				...request,
				unpriced:
					unpricedModel({ ...request, role: "usage" }, (provider, id) => registry.find(provider, id)) !== undefined,
			};
			daily.batch.add(localDay(at), readWorkspaceIdentity(cwd)?.id ?? "", priced);
			book(priced, at.getTime());
		};
		return {
			billing: (entry) => (entryUsage(entry) ? judgeBilling(entry, facts()) : undefined),
			appended: (entry, cwd) => {
				const request = requestOf(entry, session);
				if (request && spent(request.usage) && entry.billing) add(cwd, { ...request, billing: entry.billing });
			},
			spent: ({ cwd, kind, provider, model, usage, billing }) => {
				if (spent(usage)) add(cwd, { kind, provider, model, usage, billing: billing ?? facts().billingOf(provider) });
			},
		};
	};

	api.bus.on("session_start", async (_event, ctx) => {
		session = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
		uninstall();
		uninstall = installSpendCapture(capture(ctx));
		// Late requests the session before this one recorded after its end.
		await daily.flush();
	});
	api.bus.on("message_end", async (event) => {
		const message = event.message;
		if (message.role === "assistant")
			session = { provider: message.provider, id: message.responseModel ?? message.model };
	});
	api.bus.on("agent_end", async () => daily.flush());
	api.bus.on("session_compact", async () => daily.flush());
	api.bus.on("session_shutdown", async () => daily.flush());
	return () => uninstall();
}
