/**
 * `SessionUI.page` in the client (`crates/octocode-tui/WIRE.md` §4.7 `page`): a command page (`showCommandPage`) goes
 * out as one `ui.request` with the page's content, and the row the person opened comes back as `PageChoice`, with the
 * key pressed on it.
 * The page's callbacks stay here: the client answers with ids and keys only, and an answer naming a row or key the
 * page did not offer closes it as cancelled.
 */

import type { TerminalUiRequest } from "@octocodeai/octocode-contracts";
import type { DialogOptions, PageView } from "../../core/features/types/ui.ts";
import { askDialog, type DialogPorts } from "./dialog.ts";

type PageRequest = Omit<Extract<TerminalUiRequest, { method: "page" }>, "id" | "type">;
type PageChoice = { id: string; key?: string };

/** The page as the client draws it: plain data in the contract's shape, absent fields left out. */
function pageRequest(view: PageView, leaveOn: readonly string[]): PageRequest {
	return {
		method: "page",
		title: view.title,
		...(view.notes?.length ? { notes: [...view.notes] } : {}),
		...(view.alerts?.length ? { alerts: [...view.alerts] } : {}),
		...(view.facts?.length ? { facts: view.facts.map(({ label, value }) => ({ label, value })) } : {}),
		sections: view.sections.map((section) => ({
			heading: section.heading,
			rows: section.rows.map((row) => ({
				id: row.id,
				name: row.name,
				...(row.detail !== undefined ? { detail: row.detail } : {}),
				...(row.badge !== undefined ? { badge: row.badge } : {}),
				...(row.tone !== undefined ? { tone: row.tone } : {}),
				...(row.keys ? { keys: { ...row.keys } } : {}),
			})),
			...(section.empty !== undefined ? { empty: section.empty } : {}),
		})),
		...(view.hints?.length
			? {
					hints: view.hints.map(([key, verb, rank]): [string, string] | [string, string, number] =>
						rank === undefined ? [key, verb] : [key, verb, rank],
					),
				}
			: {}),
		...(view.nested !== undefined ? { nested: view.nested } : {}),
		...(view.enter !== undefined ? { enter: view.enter } : {}),
		...(view.legend?.length ? { legend: [...view.legend] } : {}),
		...(view.initialId !== undefined ? { initialId: view.initialId } : {}),
		...(view.keys?.length ? { keys: [...view.keys] } : {}),
		...(leaveOn.length ? { leaveOn: [...leaveOn] } : {}),
	};
}

/** The keys a row accepts: its own and the page's. */
function offeredKeys(view: PageView, rowId: string): ReadonlySet<string> {
	const row = view.sections.flatMap((section) => section.rows).find((candidate) => candidate.id === rowId);
	return new Set([...Object.keys(row?.keys ?? {}), ...(view.keys ?? [])]);
}

/** The printable ASCII keys `closesOn` takes: the ones the client closes the page on and types into the prompt. */
function leaveKeys(closesOn: { test(data: string): boolean } | undefined): string[] {
	if (!closesOn) return [];
	const keys: string[] = [];
	for (let code = 0x21; code < 0x7f; code++)
		if (closesOn.test(String.fromCharCode(code))) keys.push(String.fromCharCode(code));
	return keys;
}

/** Shows `view` and resolves with the row opened (and its key), or undefined on Escape, a dismissal or the client leaving. */
export function showPage(
	ports: DialogPorts,
	view: PageView,
	opts?: DialogOptions,
	closesOn?: { test(data: string): boolean },
): Promise<PageChoice | undefined> {
	const rows = new Set(view.sections.flatMap((section) => section.rows.map((row) => row.id)));
	const signal = opts?.signal ? AbortSignal.any([ports.signal, opts.signal]) : ports.signal;
	return askDialog<PageChoice | undefined>(
		{ ...ports, signal },
		pageRequest(view, leaveKeys(closesOn)),
		(answer) => {
			if (!("value" in answer) || !rows.has(answer.value)) return undefined;
			if (answer.key === undefined) return { id: answer.value };
			return offeredKeys(view, answer.value).has(answer.key) ? { id: answer.value, key: answer.key } : undefined;
		},
		undefined,
	);
}
