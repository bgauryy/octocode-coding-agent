import type { DaemonRepo } from "@octocodeai/octocode-contracts/daemon";
import type { WebWorkspacesPrefs } from "../live/web-prefs.ts";

export interface WorkspaceRow {
	repo: DaemonRepo;
	/** The name; a worktree reads `main › worktree`. */
	label: string;
	/** Drawn under its main checkout, which is the row above. */
	nested: boolean;
}
export interface WorkspaceSection {
	title: "Pinned" | "Recent" | "All workspaces";
	rows: WorkspaceRow[];
}

/** True when every character of `query` appears in `text` in order (case-insensitive); spaces in the query are ignored. */
function fuzzy(text: string, query: string): boolean {
	let at = 0;
	const haystack = text.toLowerCase();
	for (const char of query.toLowerCase().replaceAll(/\s/g, "")) {
		at = haystack.indexOf(char, at) + 1;
		if (at === 0) return false;
	}
	return true;
}

/**
 * The switcher's list: pinned, then recent, then every other workspace, each listed once. In the last section a
 * worktree follows its main checkout. Remembered ids the daemon no longer lists are dropped; `query` filters by name.
 */
export function workspaceSections(
	repos: readonly DaemonRepo[],
	prefs: WebWorkspacesPrefs,
	query: string,
): WorkspaceSection[] {
	const byId = new Map(repos.map((repo) => [repo.id, repo]));
	const mainOf = (repo: DaemonRepo) => (repo.worktree && repo.group ? byId.get(repo.group) : undefined);
	const row = (repo: DaemonRepo, nested = false): WorkspaceRow => {
		const main = mainOf(repo);
		return { repo, label: main && main !== repo ? `${main.name} › ${repo.name}` : repo.name, nested };
	};
	const taken = new Set<string>();
	const take = (ids: readonly string[]) =>
		ids.flatMap((id) => {
			const repo = byId.get(id);
			if (!repo || taken.has(id)) return [];
			taken.add(id);
			return [row(repo)];
		});
	const pinned = take(prefs.pinned);
	const recent = take(prefs.recent);
	const rest = repos.filter((repo) => !taken.has(repo.id));
	const restIds = new Set(rest.map((repo) => repo.id));
	const all = rest.flatMap((repo) => {
		const main = mainOf(repo);
		if (main && main !== repo && restIds.has(main.id)) return [];
		return [
			row(repo),
			...(repo.worktree
				? []
				: rest.filter((other) => other !== repo && mainOf(other) === repo).map((other) => row(other, true))),
		];
	});
	const sections: WorkspaceSection[] = [
		{ title: "Pinned", rows: pinned },
		{ title: "Recent", rows: recent },
		{ title: "All workspaces", rows: all },
	];
	return sections
		.map((section) => ({ ...section, rows: section.rows.filter((entry) => fuzzy(entry.label, query)) }))
		.filter((section) => section.rows.length > 0);
}
