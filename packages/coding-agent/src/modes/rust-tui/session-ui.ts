/**
 * The client-mode `SessionUI` (`crates/octocode-tui/WIRE.md` §4.7): `createSessionUI`'s request UI, whose requests
 * become `ui.request` frames and whose dismissals become `ui.dismiss`, plus the members a terminal client draws itself
 * (footer state, statuses, the working row, terminal signals, client events, the session picker, the theme). A plain
 * object: the runner copies it with `{...ui}`, so every member is an own property.
 */

import { randomUUID } from "node:crypto";
import { type TerminalHostFrame, type TerminalUiRequest, U32_MAX, U64_MAX } from "@octocodeai/octocode-contracts";
import type { BoundaryRecovery } from "../../core/boundary-recovery.ts";
import type { DialogOptions, SessionUI } from "../../core/features/index.ts";
import type { ClientUiEvent, PageView } from "../../core/features/types/ui.ts";
import type { StatusTone } from "../../core/footer-data-provider.ts";
import { withInputOrigin } from "../../core/input-origin.ts";
import type { SessionInfo } from "../../core/session-manager.ts";
import type { SessionPickerOptions } from "../../core/session-picker.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { createExtensionUi, type ExtensionUi } from "./extension-ui.ts";
import { askDialog } from "./dialog.ts";
import { createWidgetHost } from "./widgets.ts";
import { PendingDialogs } from "./pending-dialogs.ts";
import { createSessionUI, type PendingUiRequests } from "../rpc/rpc-mode/ui-context.ts";

interface ClientUiPorts {
	/** Sends a frame while the client runs; a frame for a client that has gone is dropped. */
	send(frame: TerminalHostFrame): void;
	pending: PendingUiRequests;
	/** Aborted when the client exits, closing open dialogs with their defaults. */
	signal: AbortSignal;
	/** `ask` requests by id with the countdown their caller runs, stopped by `ui.hold`. */
	holds: Map<string, () => void>;
	setStatus(key: string, text: string | undefined, tone?: StatusTone): void;
	setFooterState(state: object): void;
	pickSession(options: SessionPickerOptions): Promise<SessionInfo | undefined>;
	page(view: PageView, opts?: DialogOptions): Promise<{ id: string; key?: string } | undefined>;
	setTheme(name: string): { success: boolean; error?: string };
	/** The bridge's current keybindings, for `ui.custom` components. */
	keybindings(): KeybindingsManager;
	/** Unified boundary recovery for UI methods and listeners. */
	recovery?: BoundaryRecovery;
}

export interface ClientUi {
	ui: SessionUI;
	/** Delivers a client event to the listeners under the terminal's origin; resolves with their results. */
	emit(event: ClientUiEvent): Promise<unknown[]>;
	/** Removes every widget the features set, before a reload or a session switch (`resetFeatureUI`). */
	clearWidgets(): void;
	/** The client frames for panels, raw keys and the prompt editor hooks (`handle`). */
	extension: ExtensionUi;
}

/** The dialogs `createSessionUI` sends with a `timeout` it counts down itself. */
const TIMED_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);
/** Bounded wait for the terminal client to answer a `terminal_diagnostics` self-check request. */
const TERMINAL_DIAGNOSTICS_TIMEOUT_MS = 2_000;

/** A fire-and-forget request (`notify`, `setWorkingMessage`, …) with a fresh id. */
export function uiRequest(request: FreshUiRequest): TerminalHostFrame {
	return { type: "ui.request", request: { type: "extension_ui_request", id: randomUUID(), ...request } };
}

/** A request before it has its id: each member of the union keeps its own fields. */
type FreshUiRequest = TerminalUiRequest extends infer R ? (R extends unknown ? Omit<R, "type" | "id"> : never) : never;

/** `value` as a whole number of at most `max`; the client decodes these fields into Rust unsigned integers. */
const whole = (value: unknown, max: number): unknown =>
	typeof value === "number" ? (Number.isNaN(value) ? 0 : Math.min(max, Math.max(0, Math.round(value)))) : value;

/** Rounds and clamps the counts of a dialog request in place: its timeout, an ask card's countdown and preview. */
function boundRequest(request: Record<string, unknown>): void {
	if ("timeout" in request) request.timeout = whole(request.timeout, U64_MAX);
	const view = request.ask;
	if (typeof view !== "object" || view === null) return;
	const card = view as { timeoutSeconds?: unknown; body?: { previewLines?: unknown } };
	if ("timeoutSeconds" in card) card.timeoutSeconds = whole(card.timeoutSeconds, U32_MAX);
	if (card.body && "previewLines" in card.body) card.body.previewLines = whole(card.body.previewLines, U32_MAX);
}

/**
 * The owner the host's status lines share, the client replaces a last row of
 * this owner with the next one, so back-to-back statuses (`Model: …`, then `Thinking level: …`) do not pile up.
 */
export const STATUS_OWNER = "status";

/** A status line (`showStatus`): an info notice that replaces the status right before it. */
export const statusRequest = (message: string): TerminalHostFrame =>
	uiRequest({ method: "notify", message, notifyType: "info", owner: STATUS_OWNER });

export function createClientUi(ports: ClientUiPorts): ClientUi {
	const listeners = new Set<(event: ClientUiEvent) => unknown>();
	const pending = PendingDialogs.of(ports.pending);
	const guard = <T, F = undefined>(boundary: string, work: () => T, fallback?: F): T | F | undefined =>
		ports.recovery ? ports.recovery.guard(boundary, work, fallback) : work();
	const guardAsync = <T, F = undefined>(
		boundary: string,
		work: () => T | PromiseLike<T>,
		fallback?: F,
	): Promise<T | F | undefined> =>
		ports.recovery ? ports.recovery.guardAsync(boundary, work, fallback) : Promise.resolve().then(work);
	/** The countdown of the `ask` being sent now: `createSessionUI` sends its request synchronously. */
	let askHold: (() => void) | undefined;
	/** The timed dialog being sent now: its `timeout` for the client's countdown and the hold that stops the host's. */
	let timed: { timeout: number; hold: () => void } | undefined;
	/** Widgets the features set and did not remove. */
	const widgets = new Set<string>();
	const output = (record: object) => {
		const message = record as { type?: string; id?: string; method?: string; options?: unknown };
		if (message.type === "extension_ui_request") {
			boundRequest(record as Record<string, unknown>);
			let request = record as TerminalUiRequest;
			if (message.method === "ask" && askHold && message.id) ports.holds.set(message.id, askHold);
			if (timed && message.id && message.method && TIMED_METHODS.has(message.method)) {
				ports.holds.set(message.id, timed.hold);
				request = { ...request, timeout: whole(timed.timeout, U64_MAX) } as TerminalUiRequest;
			}
			if (message.method === "select" && message.id) pending.answerOnlyOffered(message.id, message.options);
			ports.send({ type: "ui.request", request });
		} else if (message.type === "extension_ui_dismiss" && message.id) {
			ports.holds.delete(message.id);
			ports.send({ type: "ui.dismiss", id: message.id });
		}
	};
	const base = createSessionUI(output, ports.pending, { ask: true, signal: ports.signal });
	const sentWidgetLines = new Map<string, { lines: readonly string[]; placement: string }>();
	const structuredWidgets: {
		agents?: Parameters<NonNullable<SessionUI["setStatusWidgets"]>>[0]["agents"];
		delivery?: Parameters<NonNullable<SessionUI["setStatusWidgets"]>>[0]["delivery"];
	} = {};
	let lastStructuredWidgetsJson: string | undefined;
	const sendStructuredWidgets = () => {
		const frame = {
			type: "host.widgets" as const,
			...(structuredWidgets.agents ? { agents: structuredWidgets.agents } : {}),
			...(structuredWidgets.delivery ? { delivery: structuredWidgets.delivery } : {}),
		};
		const serialized = JSON.stringify(frame);
		if (serialized === lastStructuredWidgetsJson) return;
		lastStructuredWidgetsJson = serialized;
		ports.send(frame);
	};
	const sendLinesWidget = (
		key: string,
		lines: string[] | undefined,
		options?: Parameters<SessionUI["setWidget"]>[2],
	) => {
		if (lines === undefined) {
			sentWidgetLines.delete(key);
			base.setWidget(key, undefined, options);
			return;
		}
		const placement = options?.placement ?? "aboveEditor";
		const prev = sentWidgetLines.get(key);
		if (
			prev &&
			prev.placement === placement &&
			prev.lines.length === lines.length &&
			prev.lines.every((l, i) => l === lines[i])
		) {
			return;
		}
		sentWidgetLines.set(key, { lines: [...lines], placement });
		base.setWidget(key, lines, options);
	};
	/** Component widgets, rendered here to the lines the client draws. */
	const components = createWidgetHost(
		(key, lines, options) => sendLinesWidget(key, lines, options),
		Date.now,
		ports.recovery,
	);
	const extension = createExtensionUi({
		send: ports.send,
		keybindings: ports.keybindings,
		resized: (columns, rows) => components.resize(columns, rows),
		widgetClicked: (key, line) => {
			components.click(key, line);
			// A natively drawn widget (`host.widgets`) has no component here: its owner listens for the click.
			void emit({ type: "widget.click", key, line });
		},
		recovery: ports.recovery,
	});
	/**
	 * A dialog with a timeout counts down here instead of inside `createSessionUI`, so `ui.hold` (the person started
	 * answering) can stop it; the time running out closes it with its default, as `createSessionUI`'s countdown would.
	 */
	const countdown = <T>(opts: DialogOptions | undefined, open: (opts: DialogOptions | undefined) => Promise<T>) => {
		const timeout = opts?.timeout;
		if (!timeout) return open(opts);
		const expired = new AbortController();
		const timer = setTimeout(() => expired.abort(), timeout);
		const signal = opts.signal ? AbortSignal.any([opts.signal, expired.signal]) : expired.signal;
		timed = { timeout, hold: () => clearTimeout(timer) };
		try {
			return open({ ...opts, timeout: undefined, signal }).finally(() => clearTimeout(timer));
		} finally {
			timed = undefined;
		}
	};
	const ask = base.ask;
	const ui: SessionUI = {
		...base,
		...extension.members,
		select: (title, options, opts) => countdown(opts, (own) => base.select(title, options, own)),
		confirm: (title, message, opts) => countdown(opts, (own) => base.confirm(title, message, own)),
		input: (title, placeholder, opts) => countdown(opts, (own) => base.input(title, placeholder, own)),
		editor: (title, prefill, opts) => countdown(opts, (own) => base.editor(title, prefill, own)),
		setStatusWidgets: (patch) =>
			guard("status-widgets", () => {
				if ("agents" in patch) structuredWidgets.agents = patch.agents ?? undefined;
				if ("delivery" in patch) structuredWidgets.delivery = patch.delivery ?? undefined;
				sendStructuredWidgets();
			}),
		setWidget: (key: string, content: unknown, options?: Parameters<SessionUI["setWidget"]>[2]) =>
			guard(`widget (${key})`, () => {
				// A component factory is rendered here to lines (`widgets.ts`); lines go as they are.
				if (typeof content === "function") {
					widgets.add(key);
					components.mount(key, content as Parameters<typeof components.mount>[1], options);
					return;
				}
				components.unmount(key);
				if (content === undefined) widgets.delete(key);
				else widgets.add(key);
				sendLinesWidget(key, content as string[] | undefined, options);
			}),
		...(ask
			? {
					ask: (questions, opts) => {
						askHold = opts?.hold;
						try {
							return ask(questions, opts);
						} finally {
							askHold = undefined;
						}
					},
				}
			: {}),
		// A notice filed as a warning is listed in the client's warnings summary (`host.meta.warnings`); printing it into
		// the transcript as well showed every startup warning twice (`SessionUI.notify`).
		notify: (message, type, warning) => {
			if (!warning) guard("ui notify", () => base.notify(message, type));
		},
		// The client draws statuses in its footer (`host.footer.statuses`), not as requests.
		setStatus: (key, text, tone) => ports.setStatus(key, text, tone),
		setWorkingMessage: (message) =>
			guard("working message", () =>
				ports.send(uiRequest({ method: "setWorkingMessage", ...(message !== undefined ? { message } : {}) })),
			),
		setWorkingIndicator: (options) =>
			guard("working indicator", () =>
				ports.send(
					uiRequest({
						method: "setWorkingIndicator",
						...(options?.frames ? { frames: [...options.frames] } : {}),
						...(options?.intervalMs !== undefined && options.intervalMs > 0
							? { intervalMs: Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.round(options.intervalMs))) }
							: {}),
					}),
				),
			),
		setFooterState: (state) => ports.setFooterState(state),
		signalTerminal: (sequence) => guard("terminal signal", () => ports.send({ type: "notify", sequence })),
		onClientEvent: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		pickSession: (options) => guardAsync("pick session", () => ports.pickSession(options)),
		page: (view, opts) => guardAsync("ui page", () => ports.page(view, opts)),
		setTheme: (theme) =>
			typeof theme === "string"
				? ports.setTheme(theme)
				: { success: false, error: "The terminal client applies themes by name" },
		terminalDiagnostics: async (): Promise<string[]> => {
			if (ports.signal.aborted) {
				throw new Error("The terminal client is disconnected: terminal diagnostics are unavailable.");
			}
			const expired = new AbortController();
			const timer = setTimeout(() => expired.abort(), TERMINAL_DIAGNOSTICS_TIMEOUT_MS);
			const signal = AbortSignal.any([ports.signal, expired.signal]);
			try {
				const lines = await askDialog<string[] | undefined>(
					{
						pending: ports.pending,
						request: (request) => ports.send({ type: "ui.request", request }),
						dismiss: (id) => ports.send({ type: "ui.dismiss", id }),
						signal,
					},
					{ method: "terminal_diagnostics" },
					(answer) =>
						"lines" in answer && Array.isArray(answer.lines)
							? answer.lines
							: "value" in answer && answer.value.length > 0
								? answer.value.split("\n")
								: [],
					undefined,
				);
				if (lines === undefined) {
					throw new Error(
						ports.signal.aborted
							? "The terminal client is disconnected: terminal diagnostics are unavailable."
							: `The terminal client did not answer terminal diagnostics within ${TERMINAL_DIAGNOSTICS_TIMEOUT_MS}ms.`,
					);
				}
				return lines;
			} finally {
				clearTimeout(timer);
			}
		},
	};
	const emit = (event: ClientUiEvent) =>
		withInputOrigin("terminal", () =>
			Promise.all([...listeners].map((listener) => Promise.resolve().then(() => listener(event)))),
		);
	const clearWidgets = () => {
		for (const key of widgets) ui.setWidget(key, undefined);
		sentWidgetLines.clear();
		if (structuredWidgets.agents !== undefined || structuredWidgets.delivery !== undefined) {
			structuredWidgets.agents = undefined;
			structuredWidgets.delivery = undefined;
			sendStructuredWidgets();
		}
		components.dispose();
		extension.reset();
	};
	return { ui, emit, clearWidgets, extension };
}
