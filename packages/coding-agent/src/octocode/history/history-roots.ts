import path from "node:path";
import { PARENT_SESSION_ENV, TEAM_WORKSPACE_ENV } from "@octocodeai/octocode-common/env";
import { registeredWorkspace } from "../../storage/workspace-database.ts";
import { sessionsRoot } from "../shared/home.ts";
import { archiveFolder, sessionLineage } from "./archive.ts";
import type { HistoryRoots } from "./archive/scope.ts";
export function historyRoots(workspaceId: string, env: NodeJS.ProcessEnv = process.env): HistoryRoots {
	const seen = new Set<string>();
	const folders: HistoryRoots["ownFolders"] = [];
	const add = (folder: string, relation: HistoryRoots["ownFolders"][number]["relation"]) => {
		const id = path.basename(path.dirname(folder));
		if (!id || seen.has(id)) return;
		seen.add(id);
		const parentRoot = relation === "parent session" ? env[TEAM_WORKSPACE_ENV] : undefined;
		const ownerId = parentRoot && path.isAbsolute(parentRoot) ? registeredWorkspace(parentRoot).id : workspaceId;
		folders.push({ folder, relation, workspaceId: ownerId });
	};
	const byId = (id: string | undefined, relation: HistoryRoots["ownFolders"][number]["relation"]) => {
		if (!id) return;
		try {
			add(archiveFolder(id, env), relation);
		} catch {
			// An id that cannot name a folder has no history.
		}
	};
	add(archiveFolder(undefined, env), "this session");
	for (const id of sessionLineage()) byId(id, "forked from");
	byId(env[PARENT_SESSION_ENV]?.trim(), "parent session");
	return { workspaceId, sessionsRoot: sessionsRoot(env), ownFolders: folders };
}
