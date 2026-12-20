/**
 * The pieces every picker, dialog and page puts around `ListView` (docs/tui-design.md, list contracts): the theme, the
 * row budget from the terminal, a two-column row, search that keeps the highlighted item, and the empty line that
 * names its search.
 */

import { type ListView, type ListViewTheme } from "@octocodeai/octocode-tui";
import { noMatchMessage } from "./theme-tui-helpers.ts";
import { theme } from "./theme.ts";

/** The colours of every list: accent cursor, muted foot and empty line. */
export function listTheme(): ListViewTheme {
	return {
		cursor: (text) => theme.fg("accent", text),
		position: (text) => theme.fg("muted", text),
		empty: (text) => theme.fg("muted", text),
		search: (text) => theme.fg("text", text),
	};
}

/**
 * Item rows a list may take: what the terminal leaves under `chrome` lines of title, hints and borders, between `min`
 * and `max`. Without a terminal (tests, a headless host) the list takes `max`.
 */
export function listRows(rows: number | undefined, chrome: number, max = 12, min = 3): number {
	if (!rows || rows <= 0) return max;
	return Math.max(min, Math.min(max, rows - chrome));
}

/**
 * Hand a key to a list and keep the same item highlighted when the key changed its search, so narrowing a query does
 * not lose the row the user was on. `handle` is the list's own key handler when the caller replaced `handleInput`.
 */
export function typeKeepingSelection<T>(
	list: ListView<T>,
	data: string,
	handle: (data: string) => void = (key) => list.handleInput(key),
): void {
	const before = list.getSelectedItem();
	const query = list.getQuery();
	handle(data);
	if (before === undefined || list.getQuery() === query) return;
	const index = list.getItems().indexOf(before);
	if (index >= 0) list.setSelectedIndex(index);
}

/** Set the list's empty line to `No <things>`, or `No <things> match "q"` while it searches (ListView adds `esc clears`). */
export function syncEmpty<T>(list: ListView<T>, things: string, recover?: readonly [key: string, verb: string]): void {
	list.setEmpty({ message: noMatchMessage(things, list.getQuery()), ...(recover ? { recover } : {}) });
}
