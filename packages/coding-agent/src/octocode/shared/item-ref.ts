import { isLoopbackHostname } from "./net.ts";

/** A backlog item the web page can open: `B12`. The page's route takes the same shape (`#B12`). */
export const ITEM_REF = /^B\d{1,9}$/;

const LINK_PATH = /^\/item\/(B\d{1,9})$/;

let daemonOrigin: string | undefined;

/**
 * Tells where the user-level web daemon listens (`http://127.0.0.1:<port>`), or undefined when none is known to run.
 * Drawn item links point at it: a terminal that opens links itself (VS Code's Cmd+click) reaches the daemon's
 * `/item/<id>` route, which opens the page in the browser. The link names no credential: a link in scrollback must
 * not hold one, and the route issues a one-time launch code itself.
 */
export function setItemDaemonOrigin(origin: string | undefined): void {
	daemonOrigin = origin;
}

/** The target of a drawn backlog id, or undefined when no daemon is known: the id is then drawn as plain text. */
export function itemLinkUrl(ref: string): string | undefined {
	return daemonOrigin === undefined ? undefined : `${daemonOrigin}/item/${ref}`;
}

/** The item a link target names (a loopback `/item/<id>` address on any port), or undefined for any other URL. */
export function parseItemLink(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" || !isLoopbackHostname(parsed.hostname)) return undefined;
	return LINK_PATH.exec(parsed.pathname)?.[1];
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
 * Routes a clicked URL: an item link goes to the registered handler (`/web item`, no browser round trip), anything else
 * to `fallback`; so does an item link when no handler is registered, since the daemon address opens it.
 */
export function openItemLink(url: string, fallback: (url: string) => void): void {
	const ref = parseItemLink(url);
	if (ref === undefined || handler === undefined) return fallback(url);
	handler(ref);
}
