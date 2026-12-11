import { Type } from "typebox";

/** How many workspaces the switcher remembers as recent, and how many it can pin. */
export const WEB_RECENT_CAP = 8;
export const WEB_PINNED_CAP = 20;

/** Static worker and preference routes served alongside the web page (`WEB_PAGE_ASSETS`). */
export interface WebPageAssets {
	workerRoute: string;
	workerSource: string;
	markdownWorkerRoute?: string;
	markdownWorkerSource?: () => string;
	prefsRoute: string;
}

/** The page's workspace lists in global settings (`web.workspaces`): workspace catalog ids, newest first. */
export interface WebWorkspacesPrefs {
	recent: string[];
	pinned: string[];
}

/** A stored `web.workspaces` value after `normalizeWebWorkspaces`: lists within their caps. */
export const WebWorkspacesPrefsSchema = Type.Object(
	{
		recent: Type.Array(Type.String(), { maxItems: WEB_RECENT_CAP }),
		pinned: Type.Array(Type.String(), { maxItems: WEB_PINNED_CAP }),
	},
	{ additionalProperties: false },
);

function ids(value: unknown, cap: number, known?: (id: string) => boolean): string[] {
	if (!Array.isArray(value)) return [];
	const kept = new Set<string>();
	for (const id of value) if (typeof id === "string" && !kept.has(id) && (known?.(id) ?? true)) kept.add(id);
	return [...kept].slice(0, cap);
}

/**
 * Reads any stored value as `WebWorkspacesPrefs` and never rejects: drops what is not a string, keeps the first of
 * duplicates, drops ids `known` refuses (a workspace no longer registered), then truncates to the caps.
 */
export function normalizeWebWorkspaces(value: unknown, known?: (id: string) => boolean): WebWorkspacesPrefs {
	const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
	return { recent: ids(record.recent, WEB_RECENT_CAP, known), pinned: ids(record.pinned, WEB_PINNED_CAP, known) };
}
