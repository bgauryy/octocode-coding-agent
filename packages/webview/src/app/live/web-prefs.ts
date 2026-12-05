import { normalizeWebWorkspaces, type WebWorkspacesPrefs } from "@octocodeai/octocode-contracts";
import { bearer } from "../../access.ts";
import { requestJson } from "../../request.ts";
import { WEB_PREFS_ROUTE } from "../../service-worker.ts";
import type { Theme, ThemePrefs } from "../extension.ts";

export type { WebWorkspacesPrefs };

const THEMES: readonly Theme[] = ["system", "light", "dark"];

/** Preferences the host keeps for the workspace: browser storage does not survive a launch, so the host holds them. */
export interface WebPrefs {
	sound: boolean;
	theme: Theme;
	workspaces: WebWorkspacesPrefs;
}

/** A save: the fields given replace the stored ones; `workspaces` replaces only the lists it names. */
export type WebPrefsPatch = Partial<Omit<WebPrefs, "workspaces">> & { workspaces?: Partial<WebWorkspacesPrefs> };

/** A host from before themes sends no `theme`: that reads as System; one from before the switcher remembers no workspaces. */
function prefsFrom(value: unknown): WebPrefs {
	if (typeof value !== "object" || value === null || typeof (value as WebPrefs).sound !== "boolean")
		throw new Error("Invalid preferences response");
	const { sound, theme, workspaces } = value as { sound: boolean; theme?: unknown; workspaces?: unknown };
	return {
		sound,
		theme: THEMES.find((name) => name === theme) ?? "system",
		workspaces: normalizeWebWorkspaces(workspaces),
	};
}

/** `id` first in recent, listed once, at most eight kept. */
export function withRecent(workspaces: WebWorkspacesPrefs, id: string): WebWorkspacesPrefs {
	return normalizeWebWorkspaces({ ...workspaces, recent: [id, ...workspaces.recent] });
}

/** Unpins `id` when pinned, else pins it first, at most twenty kept. */
export function togglePinned(workspaces: WebWorkspacesPrefs, id: string): WebWorkspacesPrefs {
	const pinned = workspaces.pinned.includes(id)
		? workspaces.pinned.filter((entry) => entry !== id)
		: [id, ...workspaces.pinned];
	return normalizeWebWorkspaces({ ...workspaces, pinned });
}

/** User-level, so never scoped to a session or repository. */
export async function readWebPrefs(access: string, signal?: AbortSignal): Promise<WebPrefs> {
	return prefsFrom(
		await requestJson(WEB_PREFS_ROUTE, { headers: bearer(access), signal }, "Could not load preferences"),
	);
}

/** Saves the given fields; the host keeps the others as they are. Needs the launch capability. */
export async function writeWebPrefs(access: string, prefs: WebPrefsPatch): Promise<WebPrefs> {
	return prefsFrom(
		await requestJson(
			WEB_PREFS_ROUTE,
			{
				method: "POST",
				headers: { ...bearer(access), "Content-Type": "application/json" },
				body: JSON.stringify(prefs),
			},
			"Could not save preferences",
		),
	);
}

export const themePrefs: ThemePrefs = {
	read: async (access) => (await readWebPrefs(access)).theme,
	save: async (access, theme) => {
		await writeWebPrefs(access, { theme });
	},
};
