import type { Member } from "@octocodeai/octocode-contracts/team";
import type { agentEvents } from "../../../../db/src/api.ts";
import { recordProblem } from "../../core/diagnostics-log.ts";
import { onSecond } from "../shared/clock.ts";
import type { TeamStore } from "./store.ts";
import type { ProcessIdentity } from "./store/members.ts";
import { busy, patiently } from "./store/patient.ts";
import type { PooledMemberRetire } from "./store/presence.ts";

/**
 * Multiplexes presence writes (`join`, `heartbeat`, `retire`) of up to 256 concurrent pooled subagents into a single
 * 1 Hz `BEGIN IMMEDIATE` transaction on `workspaces.db`, coalescing intermediate progress updates per agent in memory
 * so parallel waves cause zero `SQLITE_BUSY` storms.
 */
export class PoolTeamMux {
	readonly #store: TeamStore;
	readonly #upserts = new Map<string, Member>();
	readonly #retirements = new Map<string, PooledMemberRetire>();
	#stopTick: (() => void) | undefined;
	#transactions = 0;
	#closed = false;

	constructor(store: TeamStore) {
		this.#store = store;
	}

	/** Number of SQLite batch transactions committed through this multiplexer (for diagnostics and tests). */
	get committedBatches(): number {
		return this.#transactions;
	}

	/** Pending un-flushed member mutations currently buffered in memory. */
	get pendingCount(): number {
		return this.#upserts.size + this.#retirements.size;
	}

	/** Stage a pooled child's initial join or latest heartbeat; newer snapshots overwrite older un-flushed ones in O(1). */
	upsert(member: Member): void {
		if (this.#closed) return;
		this.#retirements.delete(member.id);
		this.#upserts.set(member.id, { ...member });
		this.#ensureTicker();
	}

	/**
	 * Stage a pooled child's retirement. Keeps any un-flushed join in `#upserts` ahead of the retirement in the same
	 * transaction so `agent_events` records both `create` and `delete` with final token/cost totals.
	 */
	retire(id: string, options: { now?: number; owner?: ProcessIdentity; reason?: agentEvents.EndReason } = {}): void {
		if (this.#closed) return;
		this.#retirements.set(id, {
			id,
			now: options.now ?? Date.now(),
			...(options.owner ? { owner: options.owner } : {}),
			...(options.reason ? { reason: options.reason } : {}),
		});
		this.#ensureTicker();
	}

	/** Best-effort non-blocking 1 Hz flush (`store.quick`); retries automatically on the next second if locked. */
	flushQuick(): boolean {
		if (this.pendingCount === 0) {
			this.#stopTicker();
			return true;
		}
		const snapshot = this.#takeSnapshot();
		try {
			this.#store.quick(() => {
				this.#commitSnapshot(snapshot);
			});
			if (this.pendingCount === 0) this.#stopTicker();
			return true;
		} catch (error) {
			this.#restoreSnapshot(snapshot);
			if (!busy(error)) recordProblem("team-pool-mux", error);
			return false;
		}
	}

	/** Patiently flush all pending pooled presence mutations, waiting out any concurrent writer lock. */
	async flush(signal?: AbortSignal): Promise<void> {
		while (this.pendingCount > 0) {
			signal?.throwIfAborted();
			const snapshot = this.#takeSnapshot();
			try {
				await patiently(
					this.#store,
					() => {
						this.#commitSnapshot(snapshot);
					},
					signal,
				);
			} catch (error) {
				this.#restoreSnapshot(snapshot);
				throw error;
			}
		}
		this.#stopTicker();
	}

	/** Stop background ticking and patiently drain any remaining mutations before closing. */
	async close(signal?: AbortSignal): Promise<void> {
		this.#stopTicker();
		await this.flush(signal);
		this.#closed = true;
	}

	#ensureTicker(): void {
		if (this.#stopTick || this.#closed) return;
		this.#stopTick = onSecond(() => {
			this.flushQuick();
		});
	}

	#stopTicker(): void {
		this.#stopTick?.();
		this.#stopTick = undefined;
	}

	#takeSnapshot(): { upserts: Member[]; retirements: PooledMemberRetire[] } {
		const upserts = [...this.#upserts.values()];
		const retirements = [...this.#retirements.values()];
		this.#upserts.clear();
		this.#retirements.clear();
		return { upserts, retirements };
	}

	#restoreSnapshot(snapshot: { upserts: Member[]; retirements: PooledMemberRetire[] }): void {
		for (const member of snapshot.upserts) {
			if (!this.#upserts.has(member.id) && !this.#retirements.has(member.id)) {
				this.#upserts.set(member.id, member);
			}
		}
		for (const item of snapshot.retirements) {
			if (!this.#retirements.has(item.id)) {
				this.#retirements.set(item.id, item);
			}
		}
	}

	#commitSnapshot(snapshot: { upserts: Member[]; retirements: PooledMemberRetire[] }): void {
		this.#store.presence.flushPooledBatch(
			snapshot.upserts,
			snapshot.retirements,
			this.#store.lifecycle,
			(retired, id) => {
				this.#store.callbacks.afterLeave(retired, id);
			},
		);
		this.#transactions += 1;
	}
}
