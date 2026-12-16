/**
 * Component widgets for the terminal client (`crates/octocode-tui/WIRE.md` §4.9 `setWidget`): a feature that mounts a
 * widget as a component factory (`ctx.ui.setWidget(key, (tui, theme) => Component)`) has nothing the client can run,
 * so the host builds the component, renders it to lines at the client's width (`terminal.size`) and sends those lines
 * as a lines widget. The component re-renders when it asks (`tui.requestRender`) and when the terminal resizes; a burst
 * of requests sends only the latest lines, at most once per `MIN_INTERVAL_MS`, and lines that did not change send
 * nothing.
 */

import type { BoundaryRecovery } from "../../core/boundary-recovery.ts";
import type { Component } from "@octocodeai/octocode-tui";
import type { WidgetOptions } from "../../core/features/index.ts";
import { theme } from "../../theme/theme.ts";

/** Columns and rows a widget renders for until the client reports its terminal size. */
const DEFAULT_SIZE = { columns: 100, rows: 24 };
/**
 * `octocode-tui`'s `widget_text_rows` draws one column of horizontal padding on each side (`width >= 3`), matching
 * Node's `Text(line, 1, 0)`. Component widgets must render to that inner content width so right-aligned cells never wrap.
 */
const contentColumns = (columns: number): number => (columns >= 3 ? columns - 2 : Math.max(1, columns));
/** The fastest a widget's lines are sent again: a ticking clock in a panel costs a frame a second, not one per tick. */
const MIN_INTERVAL_MS = 100;

type WidgetFactory = (tui: never, theme: never) => Component & { dispose?(): void };

/** What the host does with a widget's lines: the lines widget request, or its removal (`undefined`). */
export type WidgetSink = (key: string, lines: string[] | undefined, options?: WidgetOptions) => void;

interface Mounted {
	component: (Component & { dispose?(): void }) | undefined;
	options: WidgetOptions | undefined;
	lines: string[] | undefined;
	sentAt: number;
	timer: ReturnType<typeof setTimeout> | undefined;
	queued: boolean;
	disposed: boolean;
}

export interface WidgetHost {
	/** Mounts `factory` under `key` (replacing what was there) and sends its first lines. */
	mount(key: string, factory: WidgetFactory, options?: WidgetOptions): void;
	/** Disposes the component under `key`, if any; true when there was one. */
	unmount(key: string): boolean;
	/** A left click on line `line` of the widget under `key`; its component decides what it does (it may re-render). */
	click(key: string, line: number): void;
	/** The client's terminal size: every widget renders again at it. */
	resize(columns: number, rows: number): void;
	/** Disposes every component (a reload, a session switch, the client gone). */
	dispose(): void;
}

export function createWidgetHost(
	send: WidgetSink,
	now: () => number = Date.now,
	recovery?: Pick<BoundaryRecovery, "guard">,
): WidgetHost {
	const mounted = new Map<string, Mounted>();
	const size = { ...DEFAULT_SIZE };
	const guard = <T>(boundary: string, work: () => T): T | undefined =>
		recovery ? recovery.guard(boundary, work) : work();

	const render = (key: string, widget: Mounted) => {
		widget.queued = false;
		if (widget.disposed) return;
		widget.sentAt = now();
		if (!widget.component) return;
		const next = guard(`widget render (${key})`, () => widget.component?.render(contentColumns(size.columns)));
		if (!next) return;
		if (widget.lines && next.length === widget.lines.length && next.every((line, at) => line === widget.lines?.[at]))
			return;
		widget.lines = next;
		send(key, next, widget.options);
	};

	const schedule = (key: string, widget: Mounted) => {
		if (widget.disposed || widget.timer) return;
		const wait = Math.max(0, widget.sentAt + MIN_INTERVAL_MS - now());
		widget.timer = setTimeout(() => {
			widget.timer = undefined;
			render(key, widget);
		}, wait);
		// A widget never keeps the process alive.
		widget.timer.unref?.();
	};

	const release = (key: string, widget: Mounted) => {
		widget.disposed = true;
		if (widget.timer) clearTimeout(widget.timer);
		widget.timer = undefined;
		guard(`widget dispose (${key})`, () => widget.component?.dispose?.());
	};

	return {
		mount(key, factory, options) {
			this.unmount(key);
			// The component is built with the object it asks to render through, so a request made while it is built, or
			// by a component already replaced, finds its own widget (or none).
			const widget: Mounted = {
				component: undefined,
				options,
				lines: undefined,
				sentAt: Number.NEGATIVE_INFINITY,
				timer: undefined,
				queued: false,
				disposed: false,
			};
			const tui = {
				requestRender: () => {
					if (widget.disposed || widget.queued) return;
					widget.queued = true;
					if (widget.component) schedule(key, widget);
				},
				terminal: {
					get columns() {
						return contentColumns(size.columns);
					},
					get rows() {
						return size.rows;
					},
				},
			};
			const made = guard(`widget mount (${key})`, () => factory(tui as never, theme as never));
			if (!made) return;
			widget.component = made;
			mounted.set(key, widget);
			widget.queued = false;
			render(key, widget);
		},
		unmount(key) {
			const widget = mounted.get(key);
			if (!widget) return false;
			mounted.delete(key);
			release(key, widget);
			return true;
		},
		click(key, line) {
			const component = mounted.get(key)?.component;
			guard(`widget click (${key})`, () =>
				component?.handleMouse?.({
					type: "click",
					button: "left",
					x: 0,
					y: line,
					screenX: 0,
					screenY: line,
					width: contentColumns(size.columns),
					height: mounted.get(key)?.lines?.length ?? 0,
					shift: false,
					alt: false,
					ctrl: false,
				}),
			);
		},
		resize(columns, rows) {
			if (columns === size.columns && rows === size.rows) return;
			size.columns = columns;
			size.rows = rows;
			for (const [key, widget] of mounted) {
				guard(`widget resize (${key})`, () => widget.component?.invalidate?.());
				widget.queued = true;
				schedule(key, widget);
			}
		},
		dispose() {
			for (const [key, widget] of mounted) release(key, widget);
			mounted.clear();
		},
	};
}
