import type http from "node:http";
import { parseItemPath } from "../shared/item-ref.ts";
import { isLoopbackAddress } from "../shared/net.ts";
import { LAUNCH_DOOR_PREFIX, type LaunchCodes } from "./launch-code.ts";

/**
 * `GET /item/<workspace>/<B12>` (or the older `/item/<B12>`, which names no workspace): the target of a backlog id
 * drawn in a terminal that opens links itself (VS Code's Cmd+click). The link carries no credential, so this route takes no token and is limited to what a click can do: a loopback peer
 * making a top-level navigation (not a page's fetch, image or frame), which opens the item in the user's browser through
 * a one-time launch code. The code goes to the browser opener only, never into the answer. The door then opens the
 * workspace's page (`/w/<workspace>/`) on the item.
 */
export const ITEM_ROUTE_PREFIX = "/item/";
/** One open per item in this time: a reload loop does not spawn tabs. */
export const ITEM_OPEN_INTERVAL_MS = 2000;
const MAX_TRACKED = 200;

const PAGE = (text: string) => `<!doctype html><meta charset="utf-8"><title>Octocode</title><p>${text}</p>`;

export interface ItemRouteDeps {
	/** Read per request: the port is known only once the server listens. */
	origin: () => string;
	codes: LaunchCodes;
	/** Opens the page in the browser; false when none could open (nothing was shown). */
	openPage: (url: string) => Promise<boolean>;
	now?: () => number;
}

export class ItemRoute {
	private readonly lastOpen = new Map<string, number>();
	private readonly deps: ItemRouteDeps;
	constructor(deps: ItemRouteDeps) {
		this.deps = deps;
	}

	async handle(req: http.IncomingMessage, url: URL, res: http.ServerResponse): Promise<void> {
		const answer = (status: number, text: string) => {
			if (res.headersSent) return;
			res.writeHead(status, {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
				"referrer-policy": "no-referrer",
				"content-security-policy": "default-src 'none'",
			});
			res.end(PAGE(text));
		};
		const site = req.headers["sec-fetch-site"];
		const mode = req.headers["sec-fetch-mode"];
		if (!isLoopbackAddress(req.socket.remoteAddress)) return answer(403, "Refused: not a local request.");
		if ((site !== undefined && site !== "none") || (mode !== undefined && mode !== "navigate"))
			return answer(403, "Refused: open this link from the terminal.");
		const link = parseItemPath(url.pathname);
		if (!link) return answer(400, "Not a backlog item.");
		const { ref, workspace } = link;
		// One open per item of one workspace: refs repeat across workspaces.
		const key = `${workspace ?? ""}/${ref}`;
		const now = (this.deps.now ?? Date.now)();
		const last = this.lastOpen.get(key);
		if (last !== undefined && now - last < ITEM_OPEN_INTERVAL_MS)
			return answer(200, `Opened ${ref} in your browser. You can close this tab.`);
		this.remember(key, now);
		const target = new URL(`${this.deps.origin()}${LAUNCH_DOOR_PREFIX}${this.deps.codes.issue()}`);
		if (workspace !== undefined) target.searchParams.set("w", workspace);
		target.searchParams.set("view", "board");
		target.searchParams.set("item", ref);
		let opened = false;
		try {
			opened = await this.deps.openPage(target.href);
		} catch {
			opened = false;
		}
		// Recorded before the open so concurrent clicks open once; a failed open must not make a retry report success.
		if (!opened) this.lastOpen.delete(key);
		if (!opened) return answer(503, `Could not open ${ref} in a browser. Run /web item ${ref} in the terminal.`);
		answer(200, `Opened ${ref} in your browser. You can close this tab.`);
	}

	private remember(ref: string, now: number): void {
		if (this.lastOpen.size >= MAX_TRACKED) {
			for (const [old, at] of this.lastOpen) if (now - at >= ITEM_OPEN_INTERVAL_MS) this.lastOpen.delete(old);
			if (this.lastOpen.size >= MAX_TRACKED) this.lastOpen.clear();
		}
		this.lastOpen.set(ref, now);
	}
}
