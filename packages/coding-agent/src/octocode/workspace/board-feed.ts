import type { WorkspaceServerEvent } from "@octocodeai/octocode-contracts/protocol";
import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { backlogSnapshot } from "../backlog/snapshot.ts";
import type { BacklogStore } from "../backlog/store.ts";
import { BacklogProjection } from "./backlog-projection.ts";

/** One workspace's board as the feed reads it. */
export interface BoardSource {
	/** Moves when the file holding the board changes: one stat, checked before the revision query. */
	fileStamp(): string;
	/** Moves only when this workspace's board rows change. */
	revision(): string;
	/** The whole board, built for no particular reader. */
	load(now: number): Snapshot;
	/** Whether the process holding claims as `id` is alive. */
	lives(id: string): boolean;
}

/** The board of `store`, named `repoName` on the page. */
export function storeBoard(store: BacklogStore, repoName: string): BoardSource {
	return {
		fileStamp: () => store.revision,
		revision: () => store.backlogRevision,
		load: (now) => backlogSnapshot(store, repoName, now),
		lives: (id) => store.liveHolder(id, true) !== undefined,
	};
}

/** One open page showing a workspace's board. */
export interface BoardReader {
	/** The workspace whose board it shows. */
	readonly workspace: string;
	/** The page's session: its own claims always show live. */
	readonly self?: string;
	/** Delivers one serialized `snapshot` event. */
	send(text: string): void;
	/** Ends the page after its board could not be built or delivered. */
	end(): void;
}

interface Board {
	source: BoardSource;
	projection: BacklogProjection;
	readers: Set<BoardReader>;
	built: boolean;
	stamp: string;
	revision: string;
}

/**
 * The live boards of open pages, one per workspace however many pages and sessions show it. A tick stats each board's
 * file and asks for its revision only after the stat moved, so idle workspaces cost one stat and a write elsewhere
 * rebuilds nothing here; otherwise it re-probes claim liveness and idle boundaries. A page's own session sees its claims
 * live as an overlay on the shared board.
 */
export class BoardFeed {
	private readonly boards = new Map<string, Board>();

	/** Workspaces with an open board. */
	get size(): number {
		return this.boards.size;
	}

	/** Adds `reader` and sends it the current board; `open` names the source the first reader of a workspace uses. */
	join(reader: BoardReader, open: () => BoardSource): void {
		let board = this.boards.get(reader.workspace);
		if (!board) {
			const source = open();
			board = {
				source,
				projection: new BacklogProjection(source.load, source.lives),
				readers: new Set(),
				built: false,
				stamp: "",
				revision: "",
			};
			this.boards.set(reader.workspace, board);
		}
		board.readers.add(reader);
		try {
			const rebuilt = this.sync(board, false);
			if (rebuilt) this.fanOut(board, rebuilt);
			else this.fanOut(board, board.projection.current!, [reader]);
		} catch (error) {
			this.leave(reader);
			throw error;
		}
	}

	/** Removes `reader`; a workspace's board is released with its last reader. */
	leave(reader: BoardReader): void {
		const board = this.boards.get(reader.workspace);
		if (!board?.readers.delete(reader) || board.readers.size) return;
		board.projection.clear();
		this.boards.delete(reader.workspace);
	}

	/** Sends each changed board to its readers. */
	tick(now = Date.now()): void {
		for (const board of this.boards.values())
			this.guard(board, () => {
				const next = this.sync(board, false, now) ?? board.projection.refresh(now);
				if (next) this.fanOut(board, next);
			});
	}

	/** After a board write to `workspace`: its readers get the new board now, not at the next tick. */
	written(workspace: string): void {
		const board = this.boards.get(workspace);
		if (!board) return;
		this.guard(board, () => {
			const next = this.sync(board, true);
			if (next) this.fanOut(board, next);
		});
	}

	clear(): void {
		for (const board of this.boards.values()) board.projection.clear();
		this.boards.clear();
	}

	/** A rebuilt board when its revision moved (checked only after its file stamp moved, unless `skipStamp`). */
	private sync(board: Board, skipStamp: boolean, now = Date.now()): Snapshot | undefined {
		const stamp = board.source.fileStamp();
		if (board.built && !skipStamp && stamp === board.stamp) return undefined;
		board.stamp = stamp;
		const revision = board.source.revision();
		if (board.built && revision === board.revision) return undefined;
		const value = board.projection.read(now);
		board.revision = revision;
		board.built = true;
		return value;
	}

	private guard(board: Board, run: () => void): void {
		try {
			run();
		} catch {
			for (const reader of board.readers) reader.end();
		}
	}

	/** Serializes `value` once per distinct session and delivers it; a reader whose delivery throws is ended. */
	private fanOut(board: Board, value: Snapshot, readers: Iterable<BoardReader> = board.readers): void {
		const texts = new Map<string | undefined, string>();
		for (const reader of readers) {
			let text = texts.get(reader.self);
			if (text === undefined) {
				text = JSON.stringify({
					type: "snapshot",
					data: ownClaimsLive(value, reader.self),
				} satisfies WorkspaceServerEvent);
				texts.set(reader.self, text);
			}
			try {
				reader.send(text);
			} catch {
				reader.end();
			}
		}
	}
}

/** `value` with the claims of session `self` marked live: a page's own session is running while it shows the board. */
function ownClaimsLive(value: Snapshot, self: string | undefined): Snapshot {
	if (!self || !value.items.some((item) => item.assignee === self && !item.assigneeLive)) return value;
	return {
		...value,
		items: value.items.map((item) => (item.assignee === self ? { ...item, assigneeLive: true } : item)),
	};
}
