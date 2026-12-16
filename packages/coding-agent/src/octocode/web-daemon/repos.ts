import fs from "node:fs";
import { clipText } from "@octocodeai/octocode-common/clip";
import type { DaemonRepo } from "@octocodeai/octocode-contracts/daemon";
import { dbStamp, workspaces } from "../../../../db/src/api.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { registeredWorkspaceAgent } from "../../storage/workspace-database.ts";
import { isCurrentWorkspace } from "../../storage/workspace.ts";
import { BacklogStore } from "../backlog/store.ts";
import { workspaceAgentDir } from "../shared/home.ts";
import type { SessionRegistry } from "./sessions.ts";

export interface RepoInfo {
	id: string;
	name: string;
	root?: string;
	sessions: number;
}

/** How long a repository list is reused while the catalog and the live sessions are unchanged (checkout moves show after it). */
const SUMMARIES_TTL_MS = 5000;

type CatalogRow = ReturnType<typeof workspaces.list>[number];

/** The id of each Git checkout's main checkout (its group), from rows sharing a Git common directory. */
function groupsOf(rows: readonly CatalogRow[]): Map<string, string> {
	const byCommonDir = new Map<string, CatalogRow[]>();
	for (const row of rows)
		if (row.git) byCommonDir.set(row.git.commonDir, [...(byCommonDir.get(row.git.commonDir) ?? []), row]);
	const groups = new Map<string, string>();
	for (const members of byCommonDir.values()) {
		const sorted = [...members].sort((a, b) => a.root.localeCompare(b.root) || a.id.localeCompare(b.id));
		const main = sorted.find((row) => !row.git?.linkedWorktree) ?? sorted[0];
		for (const row of members) groups.set(row.id, main.id);
	}
	return groups;
}

export class RepoCatalog {
	private readonly env: NodeJS.ProcessEnv;
	private readonly registry: SessionRegistry;
	private readonly now: () => number;
	private cached: { key: string; at: number; list: DaemonRepo[] } | undefined;
	constructor(env: NodeJS.ProcessEnv, registry: SessionRegistry, now: () => number = Date.now) {
		this.env = env;
		this.registry = registry;
		this.now = now;
	}

	private live(): Map<string, RepoInfo> {
		const entries = new Map<string, RepoInfo>();
		for (const { repoId, repoName } of this.registry.list()) {
			const previous = entries.get(repoId);
			if (previous) previous.sessions++;
			else entries.set(repoId, { id: repoId, name: repoName, sessions: 1 });
		}
		return entries;
	}

	/** A missing checkout keeps its board. Only its bound directory can supply files to the web interface. */
	resolve(id: string): RepoInfo | undefined {
		const live = this.live().get(id);
		try {
			const row = workspaces.byId(sharedAgentDb(this.env).db, id);
			if (row)
				return {
					id,
					name: row.name,
					sessions: live?.sessions ?? 0,
					root: isCurrentWorkspace(row) ? row.root : undefined,
				};
		} catch {
			// Attached sessions can still be reached when the database is unavailable.
		}
		return live;
	}

	/**
	 * Every workspace in the catalog or with a live session, most sessions first. Reused for `SUMMARIES_TTL_MS` while the
	 * machine file (the catalog) and the live sessions are unchanged, since each build checks every checkout on disk.
	 */
	summaries(): DaemonRepo[] {
		const live = this.live();
		let stamp = "";
		try {
			stamp = dbStamp(sharedAgentDb(this.env).file);
		} catch {
			// No stamp: the list is rebuilt below, and kept only for the time limit.
		}
		const key = `${stamp}|${[...live.values()].map((item) => `${item.id}:${item.sessions}:${item.name}`).join(",")}`;
		const now = this.now();
		if (this.cached && this.cached.key === key && now - this.cached.at < SUMMARIES_TTL_MS) return this.cached.list;
		const list = this.build(live);
		this.cached = { key, at: now, list };
		return list;
	}

	private build(live: Map<string, RepoInfo>): DaemonRepo[] {
		const entries = new Map<string, DaemonRepo>();
		for (const item of live.values()) {
			const id = clipText(item.id, 64);
			if (!id) continue;
			entries.set(id, {
				id,
				name: clipText(item.name, 256),
				sessions: Number.isFinite(item.sessions) ? Math.max(0, Math.floor(item.sessions)) : 0,
				hasReports: false,
			});
		}
		try {
			const rows = workspaces.list(sharedAgentDb(this.env).db);
			const groups = groupsOf(rows);
			for (const row of rows) {
				const id = clipText(row.id, 64);
				if (!id) continue;
				const rawGroup = groups.get(row.id);
				const group = rawGroup ? clipText(rawGroup, 64) : undefined;
				entries.set(id, {
					id,
					name: clipText(row.name, 256),
					sessions: Math.max(0, Math.floor(live.get(row.id)?.sessions ?? 0)),
					hasReports: fs.existsSync(workspaceAgentDir(row.root)) && isCurrentWorkspace(row),
					...(group ? { group } : {}),
					...(row.git?.linkedWorktree ? { worktree: true as const } : {}),
				});
			}
		} catch {
			// Serve attached sessions when the persistent catalog cannot be read.
		}
		return [...entries.values()].sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
	}

	/** The board of registered workspace `id`, in its workspace's file. */
	store(id: string): BacklogStore {
		return new BacklogStore(() => registeredWorkspaceAgent(id, this.env), id);
	}
}
