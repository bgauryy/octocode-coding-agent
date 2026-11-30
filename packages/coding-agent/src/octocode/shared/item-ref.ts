import { isLoopbackHostname } from "./net.ts";

/** A backlog item the web page can open: `B12`. The page's route takes the same shape (`#B12`). */
export const ITEM_REF = /^B\d{1,9}$/;

/** Whether `id` can be a workspace catalog id in a path (`/w/<id>/`, `/r/<id>/api`): never `.` or `..`. */
export function isWorkspaceRef(id: string): boolean {
	return /^[\w.-]{1,128}$/.test(id) && id !== "." && id !== "..";
}

/** `/item/<workspace>/<B12>`, or the older `/item/<B12>` that names no workspace. */
const LINK_PATH = /^\/item\/(?:([\w.-]{1,128})\/)?(B\d{1,9})$/;

export interface ItemLinkTarget {
	ref: string;
	/** Absent in the older link form. */
	workspace?: string;
}

/** The item and workspace an `/item/...` path names, or undefined for any other path. */
export function parseItemPath(pathname: string): ItemLinkTarget | undefined {
	const match = LINK_PATH.exec(pathname);
	if (!match) return undefined;
	const [, workspace, ref] = match;
	if (workspace === undefined) return { ref };
	return isWorkspaceRef(workspace) ? { ref, workspace } : undefined;
}

let daemonOrigin: string | undefined;
let itemWorkspace: string | undefined;

/**
 * Tells where the user-level web daemon listens (`http://127.0.0.1:<port>`), or undefined when none is known to run.
 * Drawn item links point at it: a terminal that opens links itself (VS Code's Cmd+click) reaches the daemon's
 * `/item/<id>` route, which opens the page in the browser. The link names no credential: a link in scrollback must
 * not hold one, and the route issues a one-time launch code itself.
 */
export function setItemDaemonOrigin(origin: string | undefined): void {
	daemonOrigin = origin;
}

/**
 * Tells which workspace this session's drawn item ids belong to (its catalog id), or undefined when unknown: links then
 * use the older form that names no workspace. Item refs are per workspace, so a link names its own.
 */
export function setItemWorkspace(workspace: string | undefined): void {
	itemWorkspace = workspace !== undefined && isWorkspaceRef(workspace) ? workspace : undefined;
}

/**
 * The target of a drawn backlog id (`/item/<workspace>/<B12>`), or undefined when no daemon is known: the id is then
 * drawn as plain text.
 */
export function itemLinkUrl(ref: string): string | undefined {
	if (daemonOrigin === undefined) return undefined;
	return itemWorkspace === undefined ? `${daemonOrigin}/item/${ref}` : `${daemonOrigin}/item/${itemWorkspace}/${ref}`;
}

function parseItemTarget(url: string): ItemLinkTarget | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" || !isLoopbackHostname(parsed.hostname)) return undefined;
	return parseItemPath(parsed.pathname);
}

/** The item a link target names (a loopback `/item/...` address on any port), or undefined for any other URL. */
export function parseItemLink(url: string): string | undefined {
	return parseItemTarget(url)?.ref;
}

let handler: ((ref: string) => void) | undefined;

/** Registers what a click on an item link does (`/web item`); undefined removes it. */
export function setItemLinkHandler(next: ((ref: string) => void) | undefined): void {
	handler = next;
}

let clicksIntercepted = false;

/** Tells whether this terminal mode hands a click on a link to `openItemLink` (fullscreen mode does). */
export function setItemClicksIntercepted(on: boolean): void {
	clicksIntercepted = on;
}

/**
 * Whether a drawn item id can be clicked: fullscreen intercepts the click for a registered `/web item` handler, or a
 * daemon address exists for the terminal to open itself.
 */
export function itemLinksClickable(): boolean {
	return (clicksIntercepted && handler !== undefined) || daemonOrigin !== undefined;
}

/**
 * Routes a clicked URL: an item link of this session's workspace (or naming none) goes to the registered handler
 * (`/web item`, no browser round trip), anything else to `fallback`; so does an item link when no handler is registered
 * or it names another workspace, since the daemon address opens it in its own workspace.
 */
export function openItemLink(url: string, fallback: (url: string) => void): void {
	const target = parseItemTarget(url);
	if (target === undefined || handler === undefined) return fallback(url);
	if (target.workspace !== undefined && target.workspace !== itemWorkspace) return fallback(url);
	handler(target.ref);
}
