/**
 * `SessionUI.pickSession` in the client (`crates/octocode-tui/WIRE.md` §4.7 `pickSession`, §5 `sessions.list`,
 * `sessions.remove`): the picker opens as one `ui.request`, and its rows, extras and deletions are served by the
 * request's id from the ports the caller (the native `/resume`) passed, as the Node picker uses them.
 */

import type { TerminalResponseData } from "@octocodeai/octocode-contracts";
import { type SessionInfo, SessionManager } from "../../core/session-manager.ts";
import type { SessionPickerOptions, SessionRemoval, SessionScope } from "../../core/session-picker.ts";
import { checkoutText } from "../../core/worktree-path.ts";
import { isTranscriptOnlyMatch } from "../interactive/components/session-selector-search.ts";
import { askDialog, type DialogPorts } from "./dialog.ts";

type SessionList = TerminalResponseData<"sessions.list">;
type SessionRow = SessionList["sessions"][number];
type ListedExtras = NonNullable<SessionList["extras"]>[string];

/** A listed session as the client receives it: no message text, dates as ISO strings. */
function row(info: SessionInfo): SessionRow {
	return {
		path: info.path,
		id: info.id,
		cwd: info.cwd,
		...(info.name !== undefined ? { name: info.name } : {}),
		...(info.nameSource !== undefined ? { nameSource: info.nameSource } : {}),
		...(info.parentSessionPath !== undefined ? { parentSessionPath: info.parentSessionPath } : {}),
		created: info.created.toISOString(),
		modified: info.modified.toISOString(),
		messageCount: info.messageCount,
		firstMessage: info.firstMessage,
	};
}

/** Every session in this folder's list, or every session there is (`all`), as the Node picker lists them. */
async function listSessions(
	manager: SessionManager,
	scope: SessionScope,
	signal?: AbortSignal,
): Promise<SessionInfo[]> {
	if (scope === "current") return SessionManager.list(manager.getCwd(), manager.getSessionDir(), undefined, signal);
	return manager.usesDefaultSessionDir()
		? SessionManager.listAll(undefined, signal)
		: SessionManager.listAll(manager.getSessionDir(), undefined, signal);
}

interface OpenPicker {
	options: SessionPickerOptions;
	/** Every row the client was sent, by path: a pick or a delete names one of these. */
	known: Map<string, SessionInfo>;
	controller: AbortController;
	/** The last full listing, with each session's message text: a search reads it again instead of the disk. */
	listed?: { scope: SessionScope; infos: SessionInfo[] };
	/** Each folder's checkout (`main`, `worktree <name>`, `… (gone)`), read from disk once per picker. */
	checkouts: Map<string, string | undefined>;
}

export class SessionPickers {
	private readonly open = new Map<string, OpenPicker>();
	private readonly ports: DialogPorts;
	private readonly manager: () => SessionManager;
	/** Names the open session: through the session, so its `session_info_changed` event runs. */
	private readonly nameOpenSession: (name: string) => void;

	constructor(ports: DialogPorts, manager: () => SessionManager, nameOpenSession?: (name: string) => void) {
		this.ports = ports;
		this.manager = manager;
		this.nameOpenSession = nameOpenSession ?? ((name) => void this.manager().appendSessionInfo(name));
	}

	/** Resolves with the session picked, or undefined on a cancel or after a host action ran on a row. */
	async pick(options: SessionPickerOptions): Promise<SessionInfo | undefined> {
		let picker: OpenPicker | undefined;
		const answer = await askDialog<{ path: string; action?: string } | undefined>(
			this.ports,
			{
				method: "pickSession",
				initialScope: options.initialScope ?? "current",
				...(options.initialQuery ? { initialQuery: options.initialQuery } : {}),
				...(options.onlySessions ? { onlySessions: [...options.onlySessions] } : {}),
				actions: (options.actions ?? []).map((action) => action.label),
			},
			(response) =>
				"value" in response
					? { path: response.value, ...(response.action !== undefined ? { action: response.action } : {}) }
					: undefined,
			undefined,
			(id) => {
				picker = { options, known: new Map(), controller: new AbortController(), checkouts: new Map() };
				this.open.set(id, picker);
				return () => {
					picker?.controller.abort();
					this.open.delete(id);
				};
			},
		);
		const info = answer && picker?.known.get(answer.path);
		if (!info) return undefined;
		if (answer.action === undefined) return info;
		// A host action runs once the picker has closed, as in the Node picker; the pick itself resolves nothing.
		const action = options.actions?.find((candidate) => candidate.label === answer.action);
		if (action) await action.run(info);
		return undefined;
	}

	/**
	 * `sessions.list`: a picker's rows (with its extras) by its request id, or a plain listing without one. With `query` (the picker's
	 * search text), rows that match it only in their messages carry `matchedTranscript`, as the Node picker marks them
	 * (`isTranscriptOnlyMatch`); the client has no message text. Each row's folder carries its checkout (`worktree`),
	 * which the Node picker reads from disk.
	 */
	async list(request: { picker?: string; scope?: SessionScope; all?: true; query?: string }): Promise<SessionList> {
		const scope: SessionScope = request.scope ?? (request.all ? "all" : "current");
		if (request.picker === undefined) return { sessions: (await listSessions(this.manager(), scope)).map(row) };
		const picker = this.picker(request.picker);
		const only = picker.options.onlySessions;
		const { signal } = picker.controller;
		let listed: SessionInfo[];
		if (request.query !== undefined && picker.listed?.scope === scope) listed = picker.listed.infos;
		else {
			listed = await listSessions(this.manager(), scope, signal);
			picker.listed = { scope, infos: listed };
		}
		const infos = listed.filter((info) => !only || only.has(info.id));
		for (const info of infos) picker.known.set(info.path, info);
		const extras = new Map<string, ListedExtras>(picker.options.extras?.(infos.map((info) => info.id)));
		const query = request.query?.trim() ? request.query : undefined;
		for (const info of infos) {
			const worktree = this.checkout(picker, info.cwd);
			const matched = query !== undefined && isTranscriptOnlyMatch(info, query);
			if (!worktree && !matched) continue;
			extras.set(info.id, {
				...extras.get(info.id),
				...(worktree ? { worktree } : {}),
				...(matched ? { matchedTranscript: true as const } : {}),
			});
		}
		return {
			sessions: infos.map(row),
			...(extras.size > 0 ? { extras: Object.fromEntries(extras) } : {}),
		};
	}

	private checkout(picker: OpenPicker, folder: string): string | undefined {
		if (!folder) return undefined;
		if (!picker.checkouts.has(folder)) picker.checkouts.set(folder, checkoutText(folder));
		return picker.checkouts.get(folder);
	}

	/** `sessions.remove`: the picker's own removal, after the client's confirmation. */
	async remove(request: { picker: string; paths: string[] }): Promise<SessionRemoval> {
		const picker = this.picker(request.picker);
		const remove = picker.options.removeSessions;
		if (!remove) throw new Error("This session picker cannot delete sessions.");
		const unknown = request.paths.filter((path) => !picker.known.has(path));
		const infos = request.paths.flatMap((path) => picker.known.get(path) ?? []);
		const removal = infos.length > 0 ? await remove(infos) : { removed: [], problems: [] };
		for (const path of removal.removed) picker.known.delete(path);
		return {
			...removal,
			problems: [...removal.problems, ...unknown.map((path) => `${path}: not listed in this picker`)],
		};
	}

	/**
	 * `sessions.rename`: names one session the picker listed, as the Node picker's rename does (the open session through
	 * itself, any other file by appending to it). Answers the renamed row.
	 */
	async rename(request: { picker: string; path: string; name: string }): Promise<SessionRow> {
		const picker = this.picker(request.picker);
		const info = picker.known.get(request.path);
		if (!info) throw new Error(`${request.path}: not listed in this picker`);
		const name = request.name.replace(/[\r\n]+/g, " ").trim();
		if (!name) throw new Error("A session name cannot be empty.");
		if (request.path === this.manager().getSessionFile()) this.nameOpenSession(name);
		else (await SessionManager.openAsync(request.path)).appendSessionInfo(name);
		// A name the user gave has no `nameSource`.
		const { nameSource: _auto, ...rest } = info;
		const renamed: SessionInfo = { ...rest, name };
		picker.known.set(request.path, renamed);
		return row(renamed);
	}

	private picker(id: string): OpenPicker {
		const picker = this.open.get(id);
		if (!picker) throw new Error("That session picker is no longer open.");
		return picker;
	}
}
