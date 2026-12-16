/**
 * The questions asked before any session exists (folder trust, first-time setup, the `--resume` picker), drawn by the
 * Rust terminal client that started this process: the host answers its `hello` with a `host.meta` (the settings,
 * keybindings and theme, no session) and then sends `ui.request` dialogs (`crates/octocode-tui/WIRE.md` §3.10). The
 * client draws the dialog alone on the screen; the host serves what the dialogs ask (`theme.set` previews and the
 * picker's `sessions.*` requests). When the questions are done the same client stays and the session binds on it (a
 * `host.meta` with a session). No session, runtime or feature exists here: nothing of the folder is read.
 */

import { homedir } from "node:os";
import {
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	TERMINAL_TRUST_CHOICES,
	TerminalResponseDataSchemas,
	type TerminalClientFrame,
	type TerminalHostFrame,
	type TerminalHostMeta,
} from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { getCapabilities, getTerminalColorMode } from "@octocodeai/octocode-tui";
import { VERSION } from "../../config.ts";
import { KeybindingsManager } from "../../core/keybindings.ts";
import type { SessionInfo } from "../../core/session-manager.ts";
import type { SessionPickerOptions } from "../../core/session-picker.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { getAvailableThemesWithPaths } from "../../theme/theme-loader.ts";
import { folderTrustView, type TrustChoice, type TrustPromptInput } from "../../octocode/trust/prompt-view.ts";
import { type ConfigurationPort, isConfigurationRequest, serveConfiguration } from "./configuration-screen.ts";
import { askDialog, type DialogPorts } from "./dialog.ts";
import { hostSettings } from "./meta.ts";
import { PendingDialogs } from "./pending-dialogs.ts";
import { FrameDispatcher } from "./dispatch.ts";
import { type PickerManager, SessionPickers } from "./pick-session.ts";
import { ClientThemeState } from "./theme.ts";
import { hostClient, type TerminalClient, TransportClosedError } from "./transport.ts";

/** Enter is inert this long after the trust question appears, as in a running session (`trust.ts`). */
const TRUST_ARM_DELAY_MS = 300;

const isTrustChoice = (value: string): value is TrustChoice =>
	(TERMINAL_TRUST_CHOICES as readonly string[]).includes(value);

/** What a pre-session question can ask; each resolves with its default when the user cancels or the client goes away. */
export interface PreSessionScreen {
	/** The folder-trust question; anything but one of the rows offered is `not-now`. */
	trust(input: TrustPromptInput): Promise<TrustChoice>;
	/** A yes/no question with the safe answer first; cancelling is no. */
	confirm(title: string, message: string): Promise<boolean>;
	/** One labelled answer of `options` (its index), or undefined when cancelled. */
	select(title: string, options: readonly string[]): Promise<number | undefined>;
	/** The themes a cursor previews as it moves: the row's `value` that was chosen, or undefined when cancelled. */
	themeSelect(request: {
		title: string;
		body?: string[];
		rows: Array<{ label: string; note?: string; value: string }>;
	}): Promise<string | undefined>;
	/** The session picker over the sessions `manager` names; the session picked, or undefined when cancelled. */
	pickSession(manager: PickerManager, options: SessionPickerOptions): Promise<SessionInfo | undefined>;
	/** The settings list (`octocode configuration`), served over `options.configuration`: resolves when the client ends. */
	configure(): Promise<void>;
}

export interface PreSessionOptions {
	settings: SettingsManager;
	cwd: string;
	/** The catalog the client's settings list shows and writes; without it those requests are refused. */
	configuration?: ConfigurationPort;
}

/** `host.meta` without a session: who the host is, the theme, the display settings and the keybindings. */
function preSessionMeta(
	options: PreSessionOptions,
	theme: TerminalHostMeta["theme"],
	keybindings: KeybindingsManager,
): TerminalHostMeta {
	const capabilities = getCapabilities();
	return {
		type: "host.meta",
		protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION,
		version: VERSION,
		cwd: options.cwd,
		home: homedir(),
		theme,
		settings: hostSettings(options.settings, keybindings),
		keybindings: Object.fromEntries(
			Object.entries(keybindings.getResolvedBindings()).map(([id, keys]) => [
				id,
				Array.isArray(keys) ? [...keys] : keys ? [keys] : [],
			]),
		),
		platform: process.platform,
		terminal: {
			hyperlinks: capabilities.hyperlinks,
			images: false,
			colorMode: getTerminalColorMode(capabilities),
			kittyPlaceholders: capabilities.kittyPlaceholders === true,
		},
	};
}

/**
 * Serves `client` until `fn` has asked its questions: the greeting, then the dialogs. `hello` has been read. Returns
 * what `fn` returns; the client is not stopped here (`runPreSession` does that).
 */
export async function servePreSession<T>(
	client: TerminalClient,
	options: PreSessionOptions,
	fn: (screen: PreSessionScreen) => Promise<T>,
): Promise<T> {
	const hello = await client.hello;
	const themeState = new ClientThemeState(hello.terminal?.appearance ?? "unknown", hello.terminal?.colors);
	const keybindings = KeybindingsManager.create();
	const pending = new PendingDialogs();
	const writes = new Set<Promise<void>>();
	let writeFailure: { error: unknown } | undefined;
	const send = (frame: TerminalHostFrame) => {
		try {
			const task = client.send(frame);
			if (writes.has(task)) return;
			writes.add(task);
			void task.then(
				() => writes.delete(task),
				(error: unknown) => {
					writes.delete(task);
					writeFailure = { error };
					client.kill();
				},
			);
		} catch (error) {
			if (!(error instanceof TransportClosedError)) throw error;
		}
	};
	const sendMeta = () => send(preSessionMeta(options, themeState.resolve(options.settings), keybindings));
	const ports: DialogPorts = {
		pending: pending.registry,
		signal: client.signal,
		request: (request) => send({ type: "ui.request", request }),
		dismiss: (id) => send({ type: "ui.dismiss", id }),
	};
	let manager: PickerManager | undefined;
	const pickers = new SessionPickers(ports, () => {
		if (!manager) throw new Error("No session picker is open.");
		return manager;
	});

	const respond = async (frame: Extract<TerminalClientFrame, { id: string }>): Promise<void> => {
		try {
			if (options.configuration && isConfigurationRequest(frame)) {
				const data = await serveConfiguration(frame, {
					port: options.configuration,
					settings: options.settings,
					themeState,
					changed: sendMeta,
				});
				send({ type: "response", id: frame.id, ok: true, data });
				return;
			}
			switch (frame.type) {
				case "sessions.list":
					send({ type: "response", id: frame.id, ok: true, data: await pickers.list(frame) });
					return;
				case "sessions.remove":
					send({ type: "response", id: frame.id, ok: true, data: await pickers.remove(frame) });
					return;
				case "sessions.rename":
					send({ type: "response", id: frame.id, ok: true, data: await pickers.rename(frame) });
					return;
				case "theme.set": {
					// A preview of one of the themes the setup offers; nothing is saved here.
					if (!frame.preview || frame.auto) throw new Error("Only a theme preview is available before a session.");
					if (!getAvailableThemesWithPaths().some((info) => info.name === frame.name))
						throw new Error(`Unknown theme: ${frame.name}`);
					themeState.preview = frame.name;
					sendMeta();
					send({ type: "response", id: frame.id, ok: true, data: {} });
					return;
				}
				default:
					throw new Error("That is not available before a session starts.");
			}
		} catch (error) {
			send({ type: "response", id: frame.id, ok: false, error: errorMessage(error).split("\n")[0] ?? "" });
		}
	};

	const answers = new Set<Promise<void>>();
	const incoming = new FrameDispatcher({
		handle: async (frame) => {
			if (frame.type === "ui.response") pending.resolve(frame.response.id, frame.response);
			else if (frame.type === "terminal.appearance") {
				themeState.report(frame.appearance, frame.colors);
				sendMeta();
			} else if ("id" in frame && Object.hasOwn(TerminalResponseDataSchemas, frame.type)) await respond(frame);
		},
		send,
		closed: () => client.closed,
		track: (task) => {
			answers.add(task);
			void task.then(
				() => answers.delete(task),
				(error: unknown) => {
					answers.delete(task);
					writeFailure = { error };
					client.kill();
				},
			);
		},
		overloaded: (error) => {
			writeFailure = { error };
			client.kill();
		},
	});
	const reading = (async () => {
		for await (const frame of client.frames) {
			void incoming.dispatch(frame);
		}
	})();
	// The channel closing leaves nothing to answer: open dialogs take their defaults.
	const closed = reading.finally(() => pending.cancelAll());
	closed.catch(() => {});

	sendMeta();
	const screen: PreSessionScreen = {
		configure: () => closed,
		trust: (input) => {
			const view = folderTrustView(input);
			const offered = new Set<string>(view.rows.map((row) => row.value));
			return askDialog<TrustChoice>(
				ports,
				{ method: "trust", ...view, armDelayMs: TRUST_ARM_DELAY_MS },
				(answer) =>
					"value" in answer && offered.has(answer.value) && isTrustChoice(answer.value) ? answer.value : "not-now",
				"not-now",
			);
		},
		confirm: (title, message) =>
			askDialog(
				ports,
				{ method: "confirm", title, message },
				(answer) => "confirmed" in answer && answer.confirmed,
				false,
			),
		select: (title, options) =>
			askDialog<number | undefined>(
				ports,
				{ method: "select", title, options: [...options] },
				(answer) => {
					if (!("value" in answer)) return undefined;
					const index = options.indexOf(answer.value);
					return index < 0 ? undefined : index;
				},
				undefined,
			),
		themeSelect: async (request) => {
			const offered = new Set(request.rows.map((row) => row.value));
			const chosen = await askDialog<string | undefined>(
				ports,
				{ method: "themeSelect", ...request },
				(answer) => ("value" in answer && offered.has(answer.value) ? answer.value : undefined),
				undefined,
			);
			// What was previewed is dropped: the host decides what is saved.
			themeState.preview = undefined;
			if (!client.closed) sendMeta();
			return chosen;
		},
		pickSession: async (pickerManager, pickerOptions) => {
			manager = pickerManager;
			try {
				return await pickers.pick(pickerOptions);
			} finally {
				manager = undefined;
			}
		},
	};
	let result: T;
	try {
		result = await fn(screen);
	} finally {
		// The channel stays open for whatever comes next (more questions, the session): only this reader stops.
		client.releaseFrames();
		await reading.catch(() => {});
		// An answer finishing can admit a deferred state report, and either can start another write.
		while (answers.size > 0 || writes.size > 0) await Promise.allSettled([...writes, ...answers]);
	}
	if (writeFailure) throw writeFailure.error;
	return result;
}

export interface OpenPreSessionOptions extends PreSessionOptions {
	/** The client to ask on; defaults to the process's host channel (tests bring their own). */
	client?: TerminalClient;
}

/** The questions' screen on a client that keeps asking until it is released: one process, one screen. */
export interface PreSessionHandle {
	readonly screen: PreSessionScreen;
	/** The questions ended (`close` ran) or the client has gone: the next question opens a new handle. */
	readonly closed: boolean;
	/** Ends the questions. The client stays on its screen for the session. Safe to call more than once. */
	close(): Promise<void>;
}

/**
 * Greets the client; every question asked on the handle's screen is drawn by the same process, so the screen does not
 * flicker between questions. Resolves with `undefined` when there is no client (the caller asks plainly).
 */
export async function openPreSession(options: OpenPreSessionOptions): Promise<PreSessionHandle | undefined> {
	const client = options.client ?? hostClient();
	if (!client) return undefined;
	const ready = Promise.withResolvers<PreSessionScreen>();
	const release = Promise.withResolvers<void>();
	const serving = servePreSession(client, options, async (screen) => {
		ready.resolve(screen);
		await release.promise;
	});
	serving.catch((error: unknown) => ready.reject(error instanceof Error ? error : new Error(String(error))));
	let screen: PreSessionScreen;
	try {
		screen = await ready.promise;
	} catch {
		// A client that never said hello has already been closed by the transport: ask plainly.
		return undefined;
	}
	let closing: Promise<void> | undefined;
	return {
		screen,
		get closed() {
			return client.closed || closing !== undefined;
		},
		close: () =>
			(closing ??= (async () => {
				release.resolve();
				await serving.catch(() => {});
			})()),
	};
}
