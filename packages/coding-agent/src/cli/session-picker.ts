/**
 * The `--resume` picker, asked before any session exists: drawn by the Rust client's pre-session mode with search, the
 * all-folders toggle, rename and delete (`startup-screen.ts`), or a numbered list in the plain terminal
 * (`plain-prompt.ts`) where there is no screen to draw on or when a caller brings its own `io`.
 */

import { chooseRow, plain, terminalIO, type ChoiceRow, type PromptIO } from "./plain-prompt.ts";
import type { SessionInfo, SessionListProgress } from "../core/session-manager.ts";
import { sessionFileRunningPid } from "../octocode/shared/session-liveness.ts";
import { getDefaultSessionDirPath } from "../core/session-manager/storage.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { sharedPickerRemoval } from "../octocode/sessions/delete.ts";
import { onStartupScreen } from "./startup-screen.ts";

type SessionsLoader = (onProgress?: SessionListProgress, signal?: AbortSignal) => Promise<SessionInfo[]>;

/** The rows shown at once: the newest, as the loaders return them. `a` widens the folders, never the count. */
const MAX_ROWS = 20;

const label = (info: SessionInfo, all: boolean): string => {
	const title = (info.name ?? info.firstMessage).replace(/\s+/g, " ").trim() || "(no messages)";
	const clipped = title.length > 70 ? `${title.slice(0, 69)}…` : title;
	return `${clipped}${all ? `  ${info.cwd}` : ""}`;
};

/** Where the sessions are, for the picker the Rust client draws. */
export interface SessionPickerScreen {
	settings: SettingsManager;
	cwd: string;
	/** Absent: the default folder of `cwd`. */
	sessionDir: string | undefined;
}

/** Another process has the session open: the question the picker asks before it resumes it here too. */
const liveQuestion = (pid: number): string =>
	plain(`Another Octocode process (pid ${pid}) has this session open. Resume it here as well?`);

/** The picker on the Rust client's screen; `undefined` when there is none (the caller asks plainly). */
async function pickOnScreen(where: SessionPickerScreen): Promise<{ path: string | null } | undefined> {
	const asked = await onStartupScreen(where.settings, where.cwd, async (screen) => {
		const manager = {
			getCwd: () => where.cwd,
			getSessionDir: () => where.sessionDir ?? getDefaultSessionDirPath(where.cwd),
			usesDefaultSessionDir: () => where.sessionDir === undefined,
			getSessionFile: () => undefined,
			// A session renamed here is another file: the picker appends to it itself.
			appendSessionInfo: () => "",
		};
		for (;;) {
			const info = await screen.pickSession(manager, { removeSessions: sharedPickerRemoval(() => undefined) });
			if (!info) return null;
			const pid = await sessionFileRunningPid(info.path);
			if (pid === undefined) return info.path;
			if (await screen.confirm("Resume this session?", liveQuestion(pid))) return info.path;
		}
	});
	return asked && { path: asked.value };
}

/** Returns the selected session path, or null when cancelled or there is nothing to resume. */
export async function selectSession(
	currentSessionsLoader: SessionsLoader,
	allSessionsLoader: SessionsLoader,
	io?: PromptIO,
	screen?: SessionPickerScreen,
): Promise<string | null> {
	if (io === undefined && screen !== undefined) {
		const picked = await pickOnScreen(screen);
		if (picked) return picked.path;
	}
	const terminal = io ?? terminalIO;
	let all = false;
	for (;;) {
		const sessions = (await (all ? allSessionsLoader : currentSessionsLoader)()).slice(0, MAX_ROWS);
		if (sessions.length === 0 && all) {
			terminal.print("No saved sessions.");
			return null;
		}
		const rows: Array<ChoiceRow<SessionInfo>> = sessions.map((info) => ({
			label: label(info, all),
			note: `${info.messageCount} messages, ${info.modified.toISOString().slice(0, 10)}`,
			value: info,
		}));
		if (rows.length === 0) {
			terminal.print("No saved sessions in this folder.");
			all = true;
			continue;
		}
		const picked = await chooseRow(terminal, {
			title: all ? "Resume a session (all folders):" : "Resume a session:",
			rows,
			extra: all ? { a: "this folder only" } : { a: "all folders" },
		});
		if (picked === "a") {
			all = !all;
			continue;
		}
		if (picked === undefined || typeof picked === "string") return null;
		const path = picked.value.path;
		const pid = await sessionFileRunningPid(path);
		if (pid === undefined) return path;
		const confirmed = await chooseRow(terminal, {
			title: liveQuestion(pid),
			rows: [
				{ label: "Cancel", value: false },
				{ label: "Resume", value: true },
			],
		});
		if (typeof confirmed === "object" && confirmed.value) return path;
	}
}
