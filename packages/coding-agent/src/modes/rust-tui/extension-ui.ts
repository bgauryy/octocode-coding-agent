/**
 * What features draw and read through the terminal client (`crates/octocode-tui/WIRE.md` §4.11): `ui.custom` panels the
 * host renders, `onTerminalInput`, and the prompt editor's completion provider, change events and ghost text. The host
 * renders and decides; the client shows lines and forwards keys, the draft and Tab.
 */

import { randomUUID } from "node:crypto";
import { clipText } from "@octocodeai/octocode-common/clip";
import type { TerminalClientFrame, TerminalHostFrame } from "@octocodeai/octocode-contracts";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	AutocompleteSuggestions,
	Component,
} from "@octocodeai/octocode-tui";
import type { BoundaryRecovery } from "../../core/boundary-recovery.ts";
import type { SessionUI } from "../../core/features/index.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { theme } from "../../theme/theme.ts";

/** Columns and rows a panel renders for until the client reports its body (`panel.size`). */
const DEFAULT_SIZE = { width: 76, height: 24 } as const;
const MAX_ITEMS = 200;

type Custom = SessionUI["custom"];
type Disposable = Component & { dispose?(): void };
type TerminalInputHandler = Parameters<SessionUI["onTerminalInput"]>[0];
type ExtensionClientFrame = Extract<
	TerminalClientFrame,
	{
		type:
			| "panel.key"
			| "panel.size"
			| "terminal.size"
			| "widget.click"
			| "input.key"
			| "editor.change"
			| "editor.complete";
	}
>;

export interface ExtensionPorts {
	send(frame: TerminalHostFrame): void;
	/** The bridge's current keybindings (replaced on reload). */
	keybindings(): KeybindingsManager;
	/** The client's terminal size, as it reports it on start and on every resize. */
	resized?(columns: number, rows: number): void;
	/** A left click on a line of component widget `key`. */
	widgetClicked?(key: string, line: number): void;
	/** Boundary recovery for component/listener exceptions. */
	recovery?: Pick<BoundaryRecovery, "guard">;
}

interface OpenPanel {
	component: Disposable;
	size: { width: number; height: number };
	render(): void;
	close(): void;
}

/** The members of `SessionUI` this owns. */
export type ExtensionMembers = Pick<
	SessionUI,
	"custom" | "onTerminalInput" | "addAutocompleteProvider" | "onEditorChange" | "setEditorSuggestion"
>;

export interface ExtensionUi {
	members: ExtensionMembers;
	/** Applies a client frame; a handler that throws throws here. */
	handle(frame: ExtensionClientFrame): Promise<void>;
	/** Closes every panel (a reload or a session switch); listeners stay: their features bind once. */
	reset(): void;
}

/** The provider a wrapper starts from: it offers nothing, so the client's own file completion stays the fallback. */
const baseProvider: AutocompleteProvider = {
	async getSuggestions() {
		return null;
	},
	applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
		const line = lines[cursorLine] ?? "";
		const next = [...lines];
		const before = line.slice(0, cursorCol - prefix.length);
		next[cursorLine] = `${before}${item.value}${line.slice(cursorCol)}`;
		return { lines: next, cursorLine, cursorCol: before.length + item.value.length };
	},
};

interface Cursor {
	lines: string[];
	line: number;
	col: number;
}

/** The line and column of UTF-16 index `index` in `text`. */
function position(text: string, index: number): Cursor {
	const lines = text.split("\n");
	let left = Math.min(index, text.length);
	for (let line = 0; line < lines.length; line++) {
		const length = lines[line]?.length ?? 0;
		if (left <= length) return { lines, line, col: left };
		left -= length + 1;
	}
	return { lines, line: lines.length - 1, col: lines[lines.length - 1]?.length ?? 0 };
}

/** What replaces `prefix` when `item` is accepted: the provider's own `applyCompletion`, read back as an insertion. */
function insertion(provider: AutocompleteProvider, at: Cursor, prefix: string, item: AutocompleteItem): string {
	const applied = provider.applyCompletion(at.lines, at.line, at.col, item, prefix);
	const line = at.lines[at.line] ?? "";
	const before = line.slice(0, at.col - prefix.length);
	const after = line.slice(at.col);
	const next = applied.lines[at.line] ?? "";
	return next.slice(before.length, next.length - after.length);
}

export function createExtensionUi(ports: ExtensionPorts): ExtensionUi {
	const panels = new Map<string, OpenPanel>();
	const inputHandlers = new Set<TerminalInputHandler>();
	const changeHandlers = new Set<(text: string) => void>();
	const guard = <T>(boundary: string, work: () => T): T | undefined =>
		ports.recovery ? ports.recovery.guard(boundary, work) : work();
	let provider: AutocompleteProvider | undefined;
	let completing: AbortController | undefined;
	let watched = { change: false, complete: false };
	let hasSuggestion = false;

	const announceEditor = () => {
		const next = { change: changeHandlers.size > 0, complete: provider !== undefined };
		if (next.change === watched.change && next.complete === watched.complete) return;
		watched = next;
		ports.send({ type: "editor.watch", ...next });
	};

	const custom: Custom = async <T>(factory: Parameters<Custom>[0]): Promise<T | undefined> => {
		const id = randomUUID();
		const settled = Promise.withResolvers<T | undefined>();
		const size = { ...DEFAULT_SIZE };
		// Set once the factory has built it; `close` and `render` may run before.
		const held: { component?: Disposable } = {};
		let closed = false;
		let opened = false;
		let lines: string[] = [];
		let queued = false;
		const close = (result?: T) => {
			if (closed) return;
			closed = true;
			panels.delete(id);
			try {
				guard("panel dispose", () => held.component?.dispose?.());
			} finally {
				if (opened) ports.send({ type: "panel.close", id });
				settled.resolve(result);
			}
		};
		const render = () => {
			const { component } = held;
			if (closed || !component) return;
			const next = guard("panel render", () => component.render(size.width));
			if (!next) return;
			const bounded = next.slice(0, 2000).map((line) => clipText(line, 4096));
			if (bounded.length === lines.length && bounded.every((line, at) => line === lines[at])) return;
			lines = bounded;
			if (opened) ports.send({ type: "panel.lines", id, lines });
		};
		const tui = {
			requestRender: () => {
				if (queued) return;
				queued = true;
				queueMicrotask(() => {
					queued = false;
					render();
				});
			},
			terminal: {
				get columns() {
					return size.width;
				},
				get rows() {
					return size.height;
				},
			},
		};
		const made = await factory(tui as never, theme, ports.keybindings(), (result) => close(result as T));
		if (closed) {
			made.dispose?.();
			return settled.promise;
		}
		held.component = made;
		render();
		opened = true;
		panels.set(id, { component: made, size, render, close: () => close() });
		ports.send({ type: "panel.open", id, lines });
		return settled.promise;
	};

	const members: ExtensionMembers = {
		custom,
		onTerminalInput(handler) {
			inputHandlers.add(handler);
			if (inputHandlers.size === 1) ports.send({ type: "input.watch", on: true });
			return () => {
				if (!inputHandlers.delete(handler) || inputHandlers.size > 0) return;
				ports.send({ type: "input.watch", on: false });
			};
		},
		addAutocompleteProvider(wrap) {
			provider = wrap(provider ?? baseProvider);
			announceEditor();
		},
		onEditorChange(handler) {
			changeHandlers.add(handler);
			announceEditor();
			return () => {
				changeHandlers.delete(handler);
				announceEditor();
			};
		},
		setEditorSuggestion(text) {
			const next = Boolean(text);
			if (!next && !hasSuggestion) return;
			hasSuggestion = next;
			ports.send({ type: "editor.suggestion", ...(text ? { text } : {}) });
		},
	};

	const complete = async (id: string, text: string, cursor: number) => {
		completing?.abort();
		const active = provider;
		if (!active) return;
		const abort = new AbortController();
		completing = abort;
		const at = position(text, cursor);
		let suggestions: AutocompleteSuggestions | null = null;
		try {
			suggestions = await active.getSuggestions(at.lines, at.line, at.col, { signal: abort.signal, force: true });
		} catch {
			// A provider that fails offers nothing: the client falls back to its file completion.
			suggestions = null;
		}
		if (abort.signal.aborted) return;
		if (completing === abort) completing = undefined;
		const prefix = suggestions?.prefix ?? "";
		const items = (suggestions?.items ?? []).slice(0, MAX_ITEMS).map((item) => {
			const kind = (item as { kind?: string }).kind;
			return {
				label: clipText(item.label, 512),
				insert: clipText(insertion(active, at, prefix, item), 4096),
				...(item.description ? { description: clipText(item.description, 512) } : {}),
				...(kind ? { kind: clipText(kind, 64) } : {}),
			};
		});
		ports.send({ type: "editor.completions", id, prefix: clipText(prefix, 4096), items });
	};

	return {
		members,
		async handle(frame) {
			switch (frame.type) {
				case "panel.key": {
					const panel = panels.get(frame.id);
					if (!panel) return;
					guard("panel input", () => panel.component.handleInput?.(frame.data));
					panel.render();
					return;
				}
				case "panel.size": {
					const panel = panels.get(frame.id);
					if (!panel) return;
					if (panel.size.width !== frame.width || panel.size.height !== frame.height) {
						panel.size.width = frame.width;
						panel.size.height = frame.height;
						guard("panel resize", () => panel.component.invalidate?.());
					}
					panel.render();
					return;
				}
				case "terminal.size":
					ports.resized?.(frame.columns, frame.rows);
					return;
				case "widget.click":
					ports.widgetClicked?.(frame.key, frame.line);
					return;
				case "input.key":
					// The client has already acted on the key: a listener hears it and cannot consume it.
					for (const handler of inputHandlers) guard("terminal input", () => handler(frame.data));
					return;
				case "editor.change":
					for (const handler of changeHandlers) guard("editor change", () => handler(frame.text));
					return;
				case "editor.complete":
					await complete(frame.id, frame.text, frame.cursor);
			}
		},
		reset() {
			completing?.abort();
			completing = undefined;
			for (const panel of panels.values()) panel.close();
			if (inputHandlers.size > 0) {
				inputHandlers.clear();
				ports.send({ type: "input.watch", on: false });
			}
			changeHandlers.clear();
			provider = undefined;
			announceEditor();
			if (hasSuggestion) {
				hasSuggestion = false;
				ports.send({ type: "editor.suggestion" });
			}
		},
	};
}
