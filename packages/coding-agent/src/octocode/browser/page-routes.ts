import type http from "node:http";
import { normalizeWebWorkspaces, type WebPageAssets, type WebWorkspacesPrefs } from "@octocodeai/octocode-contracts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { workspaces as catalog } from "../../../../db/src/api.ts";
import { getAgentDir } from "../../config.ts";
import { FileSettingsStorage } from "../../core/settings-manager/storage.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { readJsonBody } from "../shared/json-body.ts";

type Reply = (status: number, body: unknown) => void;
/** Room for a full recent and pinned list of catalog ids (UUIDs) beside the other preferences. */
const MAX_BODY_BYTES = 4096;

/**
 * Routes both web page servers (the user-level daemon and a session's own) answer the same way: the service worker
 * that delivers notification clicks, and the workspace preferences the host keeps because a launch starts with a
 * fresh browser profile.
 */

export type { WebPageAssets };

const WEB_THEMES = ["system", "light", "dark"] as const;
type WebTheme = (typeof WEB_THEMES)[number];

/**
 * What the page may keep on the host, in the global settings file: `web.sound` (off unless turned on), `web.theme`
 * (system unless chosen) and `web.workspaces` (remembered workspaces, registered ones only).
 */
export interface WebPrefs {
	sound: boolean;
	theme: WebTheme;
	workspaces: WebWorkspacesPrefs;
}

/** A save: the fields given replace the stored ones; `workspaces` replaces only the lists it names. */
type WebPrefsPatch = Partial<Omit<WebPrefs, "workspaces">> & { workspaces?: Partial<WebWorkspacesPrefs> };

export interface WebPrefsStore {
	read(): WebPrefs;
	/** Throws when the settings file cannot be read or written; it never replaces a file that does not parse. */
	write(patch: WebPrefsPatch): WebPrefs;
}

const WorkspaceIds = Type.Array(Type.String());
const WebPrefsSchema = Type.Object(
	{
		sound: Type.Optional(Type.Boolean()),
		theme: Type.Optional(Type.Union(WEB_THEMES.map((theme) => Type.Literal(theme)))),
		workspaces: Type.Optional(
			Type.Object(
				{ recent: Type.Optional(WorkspaceIds), pinned: Type.Optional(WorkspaceIds) },
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false, minProperties: 1 },
);

/**
 * Whether `id` is a workspace in the machine catalog. When the catalog cannot be read, ids are kept: an outage must
 * not erase the remembered lists, and the workspace routes still refuse an unregistered id.
 */
function registeredInCatalog(env: NodeJS.ProcessEnv): (id: string) => boolean {
	return (id) => {
		try {
			return catalog.byId(sharedAgentDb(env).db, id) !== undefined;
		} catch {
			return true;
		}
	};
}

/** A settings-file problem whose message is safe to show the page: it names no path and quotes no content. */
class SettingsFileError extends Error {}

function parsed(text: string | undefined): Record<string, unknown> {
	if (text === undefined || text.trim() === "") return {};
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		// The parser's message can quote file content: say only what to do.
		throw new SettingsFileError("The global settings file is not valid JSON; fix it in a terminal first.", {
			cause: error,
		});
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new SettingsFileError("The global settings file is not a JSON object; fix it in a terminal first.");
	return value as Record<string, unknown>;
}

function prefsOf(settings: Record<string, unknown>, known: (id: string) => boolean): WebPrefs {
	const web = settings.web;
	const { sound, theme, workspaces } = typeof web === "object" && web !== null ? (web as Record<string, unknown>) : {};
	return {
		sound: sound === true,
		theme: WEB_THEMES.find((name) => name === theme) ?? "system",
		workspaces: normalizeWebWorkspaces(workspaces, known),
	};
}

/**
 * The preferences in the global settings file, read and written through the settings storage's own lock. `known`
 * decides which workspace ids are still registered (the machine catalog unless given); others are dropped on read and
 * on save.
 */
export function settingsWebPrefs(
	agentDir: () => string = getAgentDir,
	known: (id: string) => boolean = registeredInCatalog(process.env),
): WebPrefsStore {
	const storage = () => new FileSettingsStorage(agentDir(), agentDir());
	return {
		read() {
			let prefs: WebPrefs | undefined;
			storage().withLock(
				"global",
				(current) => {
					prefs = prefsOf(parsed(current), known);
					return undefined;
				},
				{ readOnly: true },
			);
			return prefs ?? prefsOf({}, known);
		},
		write(patch) {
			let prefs: WebPrefs | undefined;
			storage().withLock("global", (current) => {
				const settings = parsed(current);
				const web = typeof settings.web === "object" && settings.web !== null ? settings.web : {};
				const stored = prefsOf(settings, known);
				const workspaces = patch.workspaces
					? normalizeWebWorkspaces({ ...stored.workspaces, ...patch.workspaces }, known)
					: stored.workspaces;
				prefs = { ...stored, ...patch, workspaces };
				const saved = patch.workspaces ? { ...patch, workspaces } : patch;
				return `${JSON.stringify({ ...settings, web: { ...web, ...saved } }, null, 2)}\n`;
			});
			return prefs ?? prefsOf({}, known);
		},
	};
}

/**
 * `GET /octocode-sw.js`: static code, like the page itself, so it needs no token (the caller has already checked host and
 * origin). Never cached, so a new build's worker replaces the old one. Returns false for any other request.
 */
export function serveServiceWorker(
	req: http.IncomingMessage,
	pathname: string,
	res: http.ServerResponse,
	assets: WebPageAssets,
): boolean {
	if (req.method !== "GET") return false;
	if (pathname === assets.workerRoute) {
		res.writeHead(200, {
			"content-type": "text/javascript; charset=utf-8",
			"cache-control": "no-store",
			"service-worker-allowed": "/",
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'",
		});
		res.end(assets.workerSource);
		return true;
	}
	if (assets.markdownWorkerRoute && pathname === assets.markdownWorkerRoute && assets.markdownWorkerSource) {
		res.writeHead(200, {
			"content-type": "text/javascript; charset=utf-8",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'",
		});
		res.end(assets.markdownWorkerSource());
		return true;
	}
	return false;
}

/**
 * `GET` and `POST /api/web-prefs`, after the caller has authenticated the request (and, for a POST, checked that the
 * capability may change settings). Returns false for any other route.
 */
export async function handleWebPrefsRequest(
	req: http.IncomingMessage,
	pathname: string,
	store: WebPrefsStore,
	reply: Reply,
	assets: WebPageAssets,
): Promise<boolean> {
	if (pathname !== assets.prefsRoute) return false;
	if (req.method !== "GET" && req.method !== "POST") {
		reply(405, { error: "Method not allowed" });
		return true;
	}
	try {
		if (req.method === "GET") {
			reply(200, store.read());
			return true;
		}
		const body = await readJsonBody(req, reply, MAX_BODY_BYTES);
		if (body === undefined) return true;
		if (!Value.Check(WebPrefsSchema, body)) {
			reply(400, { error: "Invalid preferences" });
			return true;
		}
		reply(200, store.write(body));
	} catch (error) {
		// Only a message written for the page is passed on: other errors can carry the settings path under the home directory.
		reply(500, {
			error: `The preferences could not be saved.${error instanceof SettingsFileError ? ` ${error.message}` : ""}`,
		});
	}
	return true;
}
