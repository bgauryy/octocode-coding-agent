import { randomBytes } from "node:crypto";
import { sha256Hasher } from "@octocodeai/octocode-common/atomic-file";
import type http from "node:http";
import { LAUNCH_ACCESS_KEY, launchHash } from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { ITEM_REF, isWorkspaceRef } from "../shared/item-ref.ts";

type Reply = (status: number, body: unknown, headers?: Record<string, string>) => void;

/**
 * What `/web` opens instead of a page server's token, on the user-level daemon and on a session's own server alike. A
 * URL given to `xdg-open` or a browser sits in a process argument, which another local user can read on a shared Linux
 * host (`/proc/<pid>/cmdline`, unless `hidepid` is set), and a browser may keep it for its lifetime. The token would be
 * the server's capability from then on. This code opens the page once: the first request answers a small page that puts
 * the token in session storage and replaces itself with the page, whose address holds no token. A browser records every
 * address it visits in its history (and may sync it), so the token never rides one; only a browser whose storage is
 * blocked gets it in the page's fragment, which the browser never sends and the page moves out of the address
 * (`webview/src/access.ts`). A code nobody used (no browser came up) ends on its own, so one left in an argument is not
 * a lasting capability.
 */

/** The route that hands out a code (the server's own token only, under `/api/admin/`). */
export const LAUNCH_CODE_ROUTE = "/api/admin/launch-code";
/**
 * The page's one-time door: `/open/<code>?s=<session>&w=<workspace>&view=<view>&item=<B12>`; takes no bearer token.
 * `w` opens that workspace's page (`/w/<workspace>/`, an item link's target); `s` keeps the launching session's scope.
 */
export const LAUNCH_DOOR_PREFIX = "/open/";
export const CODE_LIFETIME_MS = 5 * 60_000;
const VIEW = /^[a-z]{1,32}$/;
const SECTION = /^[a-z][a-z0-9-]{0,31}$/;
const SESSION = /^[\w.-]{1,128}$/;
const CODE = /^[\w-]{1,128}$/;
/** A local server that does not answer for this long is treated as gone. */
const ISSUE_TIMEOUT_MS = 5_000;

export class LaunchCodes {
	private readonly codes = new Map<string, number>();
	private readonly now: () => number;
	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	issue(): string {
		const code = randomBytes(32).toString("hex");
		for (const [old, expires] of this.codes) if (expires <= this.now()) this.codes.delete(old);
		this.codes.set(code, this.now() + CODE_LIFETIME_MS);
		return code;
	}

	/** Whether `code` is live; a live code works once. */
	take(code: string): boolean {
		const expires = this.codes.get(code);
		this.codes.delete(code);
		return expires !== undefined && expires > this.now();
	}
}

/** The door page's one script: it reads the launch block, stores the token and replaces itself with the page. */
const DOOR_SCRIPT =
	'const launch = JSON.parse(document.getElementById("launch").textContent);' +
	"try { sessionStorage.setItem(launch.key, launch.access); location.replace(launch.to); }" +
	" catch { location.replace(launch.fallback); }";
/** The door page runs that script alone, allowed by its hash; it loads, frames and submits nothing. */
const DOOR_POLICY = `default-src 'none'; script-src 'sha256-${sha256Hasher().update(DOOR_SCRIPT).digest("base64")}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/**
 * Answers `GET /open/<code>`: a page that hands the launch token to the page through session storage and opens it, or a
 * refusal that says how to get a new link. `to` is the page with its session and view and no token; `fallback` carries
 * the token in its fragment, for a browser whose storage is blocked. Neither answer is cached or sends a referrer.
 */
export function openDoor(
	url: URL,
	codes: LaunchCodes,
	launchToken: string,
	res: http.ServerResponse,
	reply: Reply,
): void {
	if (!codes.take(url.pathname.slice(LAUNCH_DOOR_PREFIX.length)))
		return reply(401, { error: "This link was already used or has expired. Run /web again." });
	const session = url.searchParams.get("s");
	const view = url.searchParams.get("view");
	const item = url.searchParams.get("item");
	const section = url.searchParams.get("section");
	const workspace = url.searchParams.get("w");
	const page = workspace && isWorkspaceRef(workspace) ? `/w/${workspace}/` : "/";
	const query = session && SESSION.test(session) ? `?s=${session}` : "";
	const knownView = view && VIEW.test(view) ? view : undefined;
	const knownItem = item && ITEM_REF.test(item) ? item : undefined;
	const knownSection = knownView === "settings" && section && SECTION.test(section) ? section : undefined;
	const fragment = new URLSearchParams({
		access: launchToken,
		...(knownView ? { view: knownView } : {}),
		...(knownItem ? { item: knownItem } : {}),
		...(knownSection ? { section: knownSection } : {}),
	});
	const launch = {
		key: LAUNCH_ACCESS_KEY,
		access: launchToken,
		to: `${page}${query}${launchHash(knownView, knownItem, knownSection)}`,
		fallback: `${page}${query}#${fragment.toString()}`,
	};
	res.writeHead(200, {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"content-security-policy": DOOR_POLICY,
	});
	res.end(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Octocode</title>` +
			`<script type="application/json" id="launch">${JSON.stringify(launch).replace(/</g, "\\u003c")}</script>` +
			`<script>${DOOR_SCRIPT}</script></head><body></body></html>`,
	);
}

/**
 * The one-time door of the page server at `serverUrl` (`http://127.0.0.1:<port>/#access=<token>`): the server issues the
 * code to its own token, which stays in this process. Throws when the server does not answer or issues no code.
 */
export async function requestLaunchDoor(serverUrl: string): Promise<URL> {
	const server = new URL(serverUrl);
	const token = new URLSearchParams(server.hash.slice(1)).get("access");
	if (!token) throw new Error("The workspace server's address carries no access token. Run /web again.");
	let answer: Response;
	try {
		answer = await fetch(new URL(LAUNCH_CODE_ROUTE, server.origin), {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			redirect: "error",
			signal: AbortSignal.timeout(ISSUE_TIMEOUT_MS),
		});
	} catch (error) {
		throw new Error("The workspace server did not answer for a launch code. Run /web again.", { cause: error });
	}
	const body: unknown = answer.ok ? await answer.json() : await answer.body?.cancel();
	const code = isRecord(body) ? body.code : undefined;
	if (typeof code !== "string" || !CODE.test(code))
		throw new Error(`The workspace server did not issue a launch code (HTTP ${answer.status}). Run /web again.`);
	return new URL(`${server.origin}${LAUNCH_DOOR_PREFIX}${code}`);
}
