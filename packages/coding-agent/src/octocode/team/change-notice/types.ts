import type { DirEvent, NativeDirWatch } from "./watch-pool.ts";
import type { ChangeNotice, ChangeNoticeFacts, ChangeNoticePlan } from "@octocodeai/octocode-contracts/change-notice";

/** A path the session holds (workspace-relative, `/`-separated) and the item it came from, if any. */
export interface HeldPath {
	path: string;
	item?: string;
}

/** What the notices need of the host. */
export interface ChangeNoticePorts {
	/** The workspace root, or undefined before the session joined one. */
	workspace(): string | undefined;
	/** This session's agent name. */
	self(): string | undefined;
	/** Its live reservations and the paths of the items it holds. */
	held(): HeldPath[];
	/** The newest edit-log row per path (agent, time, the writer's reason) since `sinceMs`, by any agent, newest first. */
	edits(sinceMs: number): Array<{ path: string; agent: string; at: number; reason?: string }>;
	/** What the session waits on (active `landed` and `unlocked` waits). */
	waiting(): { agents: string[]; paths: string[] };
	/** The Rust rule (`changeNoticePlan`). */
	plan(facts: ChangeNoticeFacts): ChangeNoticePlan;
	/** Appends the notice: for the agent's next step, or, when `quiet`, for its next turn. */
	deliver(text: string, quiet?: boolean): void;
	/** The agents that are this session's own live children. */
	children?(): string[];
	/** Fires the `PathChanged` hook for one entry and settles when it ended (never rejects); its writes are the session's own. */
	hook?(notice: ChangeNotice): Promise<void>;
	/** Whether related (folder and import) changes are told. */
	related(): boolean;
	/** Opens the native directory watcher for `root`; defaults to the Rust addon's (a test passes a fake). */
	watcher?(root: string, onEvents: (events: DirEvent[]) => void): NativeDirWatch;
	now?(): number;
}

/**
 * What one of the session's writes may change: its paths (absolute; a `/`-ended one is a folder), `{ command }` for a
 * command whose targets are unknown, or `"hook"` for its own `PathChanged` hook.
 */
export type OwnTargets = readonly string[] | { command: string } | "hook";
