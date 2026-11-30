/** A plain catalog or session id; never only dots, which would walk up a route (`/r/../api`). */
const SCOPE_ID = /^(?!\.+$)[\w.-]{1,128}$/;
/** `/w/<workspaceId>/` or `/w/<workspaceId>/s/<sessionId>/`, with or without the trailing slash. */
const SCOPE_PATH = /^\/w\/([^/]+)(?:\/s\/([^/]+))?\/?$/;
/** A hash that names a view (`#table?…`), not an item (`#B12`) or the new-item sheet. */
const VIEW_HASH = /^#([a-z][a-z-]*)(?:\?|$)/;

export type PageScope = { kind: "session" | "repo"; id: string } | undefined;

/** Where the page is: path and query, e.g. `/w/abc/?x=1`. Reads `location` piecewise, as a test may stub only part of it. */
function here(): string {
	return `${location.pathname ?? ""}${location.search ?? ""}`;
}

function split(where: string): { path: string; search: string } {
	const query = where.indexOf("?");
	return query < 0 ? { path: where, search: "" } : { path: where.slice(0, query), search: where.slice(query) };
}

/**
 * What this page is bound to (the user-level daemon): a session from `?s=<id>` or `/w/<ws>/s/<id>/`, else a
 * workspace from `/w/<id>/` or the legacy `?r=<id>`; otherwise the host's own session.
 */
export function pageScope(where = here()): PageScope {
	const { path, search } = split(where);
	const params = new URLSearchParams(search);
	const session = params.get("s");
	if (session && SCOPE_ID.test(session)) return { kind: "session", id: session };
	const match = SCOPE_PATH.exec(path);
	if (match) {
		const [, workspace, pathSession] = match;
		if (pathSession !== undefined) return SCOPE_ID.test(pathSession) ? { kind: "session", id: pathSession } : undefined;
		return SCOPE_ID.test(workspace) ? { kind: "repo", id: workspace } : undefined;
	}
	const repo = params.get("r");
	if (repo && SCOPE_ID.test(repo)) return { kind: "repo", id: repo };
	return undefined;
}

/** A host route made specific to this page's scope: `/s/<id>/api/application`, `/r/<id>/api/reports`, or unchanged. */
export function scopedRoute(route: string, where = here()): string {
	const scope = pageScope(where);
	return scope ? `/${scope.kind === "session" ? "s" : "r"}/${scope.id}${route}` : route;
}

/** The page path of a workspace: `/w/<id>/`. */
export function workspacePath(id: string): string {
	return `/w/${encodeURIComponent(id)}/`;
}

/** The address of an old `/?r=<id>#x` link as `/w/<id>/#x`, keeping other query parameters; undefined for any other address. */
export function legacyScopeUrl(path: string, search: string, hash: string): string | undefined {
	if (path !== "/") return undefined;
	const params = new URLSearchParams(search);
	const repo = params.get("r");
	if (params.has("s") || !repo || !SCOPE_ID.test(repo)) return undefined;
	params.delete("r");
	const rest = params.toString();
	return `${workspacePath(repo)}${rest ? `?${rest}` : ""}${hash}`;
}

/** Where a switch to workspace `id` goes: the same view, without filters or an open item, which name values of the old one. */
export function workspaceUrl(id: string, hash: string): string {
	const view = VIEW_HASH.exec(hash)?.[1];
	return `${workspacePath(id)}#${view && view !== "new" ? view : "board"}`;
}
