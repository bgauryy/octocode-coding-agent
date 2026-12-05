/**
 * The bridge's live state for one client (`crates/octocode-tui/WIRE.md` §3): the features bound in `terminal-client`
 * mode with the client-mode `SessionUI`, the application connection it forwards (opened with the terminal's origin), the
 * host frames, and the rebind and resync rules. `index.ts` owns the process lifecycle around it; `requests.ts` answers
 * the client's frames.
 */

import type {
	ApplicationConnection,
	TerminalHello,
	TerminalHostFrame,
	TerminalHostMeta,
} from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { primeTmuxCaches } from "@octocodeai/octocode-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { getApplicationPort } from "../../core/application/index.ts";
import type { ApplicationService } from "../../core/application/service.ts";
import { KeybindingsManager } from "../../core/keybindings.ts";
import { setItemClicksIntercepted } from "../../octocode/shared/item-ref.ts";
import type { PendingUiRequests } from "../rpc/rpc-mode/ui-context.ts";
import { setTheme as applyTheme } from "../../theme/theme.ts";
import { HostCommandsFeed } from "./commands.ts";
import { type DialogPorts, OpenDialogs } from "./dialog.ts";
import { PendingDialogs } from "./pending-dialogs.ts";
import { BridgeFooter } from "./footer.ts";
import { assertHostFrame } from "./frame-check.ts";
import { hostMeta, startupFacts, type StartupReason, type TerminalStartup } from "./meta.ts";
import { SentText } from "./open.ts";
import { showPage } from "./page.ts";
import { SessionPickers } from "./pick-session.ts";
import { ClientStream } from "./stream.ts";
import { startHostBeat } from "./beat.ts";
import { DEFAULT_RENDER_WIDTH } from "./message-render.ts";
import { BridgeQueue } from "./queue.ts";
import { type ClientUi, createClientUi, statusRequest, uiRequest } from "./session-ui.ts";
import { bridgeCommandActions, keybindingNotices } from "./surfaces.ts";
import { BackgroundTasks } from "./tasks.ts";
import { type ClientTheme, ClientThemeState, registerSessionThemes } from "./theme.ts";
import { type TerminalClient, TransportClosedError } from "./transport.ts";

type NoticeLevel = "info" | "warning" | "error";

/** How long a changed width or theme settles before the client's custom messages are drawn again. */
const REDRAW_DELAY_MS = 150;

export class Bridge {
	readonly runtime: AgentSessionRuntime;
	readonly client: TerminalClient;
	/** The registry `createSessionUI` and the bridge's own dialogs write through `dialogs`, the one owner. */
	readonly pending: PendingUiRequests = new Map();
	readonly pendingDialogs: PendingDialogs = PendingDialogs.of(this.pending);
	private readonly asked = new OpenDialogs(this.pending);
	/** Countdowns of open `ask` requests, stopped by `ui.hold`. */
	readonly holds = new Map<string, () => void>();
	/** Aborted when the client's channel closes (`client.signal`) or the bridge lets it go: open dialogs take their defaults. */
	readonly uiAbort = new AbortController();
	readonly footer: BridgeFooter;
	readonly pickers: SessionPickers;
	/** The session's queues and the input the bridge holds (`host.queue`). */
	readonly queue: BridgeQueue;
	/** What the client was shown, which is all `open` opens: every frame is recorded where it is written (`write`). */
	readonly sent = new SentText();
	readonly dialogs: DialogPorts;
	/** Errors no handler expected, for the exit report. */
	readonly faults: Error[] = [];
	readonly theme: ClientThemeState;
	keybindings: KeybindingsManager;
	/** A feature asked the process to end (`ctx.shutdown()`). */
	shutdownRequested = false;
	private readonly stream: ClientStream;
	private clientUi: ClientUi | undefined;
	private reason: StartupReason = "startup";
	private nextReason: StartupReason | undefined;
	private lastMeta: TerminalHostMeta | undefined;
	/** `host.meta.startup`, read once per bound session (`bind`, `rebind`, `afterReload`), not on every resend. */
	private startup: TerminalStartup | undefined;
	private readonly tasks = new BackgroundTasks((error) => this.fault(error));
	/** `host.meta` and `host.commands` went out: the client may get the other frames now. */
	private greeted = false;
	/** `host.commands` for the bound session; `refresh` resends it when it moved. */
	readonly commands = new HostCommandsFeed((frame) => this.send(frame));
	/** The CLI's `--verbose`: the startup header shows whatever `quietStartup` says, as in the Node UI. */
	private readonly verbose: boolean;

	constructor(runtime: AgentSessionRuntime, client: TerminalClient, hello: TerminalHello, verbose = false) {
		this.runtime = runtime;
		this.client = client;
		this.verbose = verbose;
		// The transport owns the lifecycle: its signal ends this one (a channel already closed ends it at once).
		if (client.signal.aborted) this.uiAbort.abort();
		else client.signal.addEventListener("abort", () => this.uiAbort.abort(), { once: true });
		this.theme = new ClientThemeState(hello.terminal?.appearance ?? "unknown", hello.terminal?.colors);
		this.keybindings = KeybindingsManager.create();
		this.footer = new BridgeFooter(
			runtime.cwd,
			(frame) => {
				if (this.greeted) this.send(frame);
			},
			(name) => {
				// The session's name is `host.meta`'s: it goes again when the session was renamed.
				if (name !== this.lastMeta?.sessionName) this.sendMeta();
			},
		);
		this.footer.countProviders(runtime.session);
		this.dialogs = {
			pending: this.pending,
			signal: this.uiAbort.signal,
			request: (request) => this.tasks.track(this.write({ type: "ui.request", request })),
			dismiss: (id) => this.tasks.track(this.write({ type: "ui.dismiss", id })),
		};
		// Renaming the open session goes through the session, so its features hear `session_info_changed`.
		this.pickers = new SessionPickers(
			this.dialogs,
			() => this.session.sessionManager,
			(name) => this.session.setSessionName(name),
		);
		this.queue = new BridgeQueue(this);
		this.stream = new ClientStream({
			write: (frame) => this.write(frame),
			session: () => this.session,
			width: () => this.columns,
			closed: () => this.closed,
			run: (work) => this.run(work),
			resynced: () => this.queue.publish(),
		});
		// Clicks on drawn links reach the host (`open`), as in the Node UI's fullscreen mode: backlog ids are links.
		setItemClicksIntercepted(true);
		this.stopBeat = startHostBeat(
			() => this.session.isStreaming,
			(frame) => this.send(frame),
		);
	}

	/** Columns of the client's terminal, from its `terminal.size`; custom messages are drawn for it. */
	columns = DEFAULT_RENDER_WIDTH;
	private redrawTimer: NodeJS.Timeout | undefined;
	private readonly stopBeat: () => void;

	/** The client reported its size: custom messages drawn for another width are drawn again, once resizing settles. */
	setColumns(columns: number): void {
		if (!(columns > 0) || columns === this.columns) return;
		this.columns = columns;
		this.redrawMessages();
	}

	/**
	 * The theme the client shows changed (its terminal's appearance or colours, a setting): the host's own theme follows,
	 * as the Node UI's does, and the custom messages drawn in the old one are drawn again.
	 */
	private themeMoved(): void {
		const name = this.lastMeta?.theme?.name;
		if (name) applyTheme(name);
		this.redrawMessages();
	}

	/** Custom messages the client holds are drawn again (width or theme moved); a burst of changes sends one snapshot. */
	private redrawMessages(): void {
		clearTimeout(this.redrawTimer);
		this.redrawTimer = setTimeout(() => {
			this.redrawTimer = undefined;
			if (!this.closed) this.run(() => this.stream.redraw());
		}, REDRAW_DELAY_MS);
	}

	get session(): AgentSession {
		return this.runtime.session;
	}

	get port(): ApplicationService {
		return getApplicationPort(this.session);
	}

	/** The connection typed input and `app` commands run on; absent only while a rebind swaps it. */
	get connection(): ApplicationConnection {
		const connection = this.stream.current;
		if (!connection) throw new Error("The session is being replaced; try again.");
		return connection;
	}

	get ui(): ClientUi {
		if (!this.clientUi) throw new Error("The terminal client is not bound yet.");
		return this.clientUi;
	}

	/** The client has gone, or the bridge let it go: nothing more reaches it. */
	get closed(): boolean {
		return this.uiAbort.signal.aborted;
	}

	/**
	 * Sends a frame; a frame for a client that has already gone, or that the bridge let go, is dropped (it can draw
	 * nothing more). The channel can fail before the transport marks it closed, so its refusal is a drop too: callers
	 * include event listeners (the footer's git watcher), which must never throw.
	 */
	send(frame: TerminalHostFrame): void {
		if (this.closed) return;
		try {
			this.tasks.track(this.write(frame));
		} catch (error) {
			if (!(error instanceof TransportClosedError)) throw error;
		}
	}

	/** The one place a frame leaves by; resolves once the client has room for the next, throws once it has gone. */
	private write(frame: TerminalHostFrame): Promise<void> {
		assertHostFrame(frame);
		this.sent.record(frame, this.runtime.cwd);
		if (frame.type === "ui.request") this.asked.sent(frame.request);
		return this.client.send(frame);
	}

	notice(message: string, level: NoticeLevel = "info"): void {
		this.send(uiRequest({ method: "notify", message, notifyType: level }));
	}

	/** A status line (`showStatus`): an info notice that replaces the status right before it. */
	status(message: string): void {
		this.send(statusRequest(message));
	}

	/** Runs `work` in the background; an unexpected failure is reported, never left unhandled. */
	run(work: () => Promise<void>): void {
		this.tasks.track(work());
	}

	/** A failure no handler expected: kept for the exit report and shown while the client runs. */
	fault(error: unknown): void {
		// A frame for a client that just exited is expected to fail.
		if (error instanceof TransportClosedError) return;
		this.faults.push(error instanceof Error ? error : new Error(String(error)));
		this.notice(`Terminal bridge error: ${errorMessage(error)}`, "error");
	}

	/** Resolves once every background task has settled, or after `limitMs`. */
	settle(limitMs: number): Promise<void> {
		return this.tasks.settle(limitMs);
	}

	/** The handshake's answer (WIRE.md §3): `host.meta` (the settings are in it), then `host.commands`. */
	greet(): void {
		registerSessionThemes(this.session);
		this.sendMeta();
		this.sendCommands();
		this.greeted = true;
		// Inside tmux, passthrough and the attached terminal come from tmux: `host.meta` goes again once they are known.
		this.run(() => primeTmuxCaches().then(() => this.refreshMeta()));
	}

	/** `host.meta` with `theme`, or the theme the setting resolves to now. */
	sendMeta(theme?: ClientTheme): void {
		const before = JSON.stringify(this.lastMeta?.theme);
		this.lastMeta = this.metaFrame(theme);
		this.send(this.lastMeta);
		if (before !== JSON.stringify(this.lastMeta.theme)) this.themeMoved();
		this.showThemeFailure();
	}

	/** A new `host.meta` when anything in it moved. */
	private refreshMeta(): void {
		const next = this.metaFrame();
		if (JSON.stringify(next) === JSON.stringify(this.lastMeta)) return;
		const themeMoved = JSON.stringify(next.theme) !== JSON.stringify(this.lastMeta?.theme);
		this.lastMeta = next;
		this.send(next);
		if (themeMoved) this.themeMoved();
		this.showThemeFailure();
	}

	/** The startup notices went out (`surfaces.ts`): a theme that does not load is said from here on. */
	beginNotices(): void {
		this.theme.beginNotices();
		this.showThemeFailure();
	}

	/** The theme the setting names did not load when it was last resolved: say so once, as the Node UI does. */
	private showThemeFailure(): void {
		const failure = this.theme.failureToSay();
		if (failure) this.notice(failure, "error");
	}

	private metaFrame(theme = this.theme.resolve(this.session.settingsManager)): TerminalHostMeta {
		return hostMeta({
			session: this.session,
			cwd: this.runtime.cwd,
			theme,
			startup: (this.startup ??= startupFacts(this.session, this.reason)),
			keybindings: this.keybindings,
			verbose: this.verbose,
		});
	}

	/**
	 * After a setting changed: one `host.meta`, which carries the settings, when anything in it moved (a setting, the
	 * theme, or the terminal's colour mode, hyperlinks and images, which the settings' terminal overrides decide).
	 */
	settingsChanged(): void {
		this.refreshMeta();
	}

	sendCommands(): void {
		this.commands.sendNow(this.session);
	}

	/**
	 * What the features drew goes with them, before a reload or a session switch, as the Node UI's `resetFeatureUI`
	 * clears it: their footer statuses, their widgets and the working row's text and indicator. The next features draw
	 * their own.
	 */
	resetFeatureUi(): void {
		this.footer.data.clearFeatureStatuses();
		this.clientUi?.clearWidgets();
		this.send(uiRequest({ method: "setWorkingMessage" }));
		this.send(uiRequest({ method: "setWorkingIndicator" }));
	}

	/** After a reload: keybindings, settings, commands and theme may all have changed. */
	afterReload(): void {
		// A new manager reads `keybindings.json` again.
		this.keybindings = KeybindingsManager.create();
		this.reason = "reload";
		this.startup = undefined;
		registerSessionThemes(this.session);
		this.sendMeta();
		this.sendCommands();
		keybindingNotices(this);
	}

	/** A new `host.meta` when the theme the setting resolves to is not the one the client has. */
	refreshTheme(): void {
		const next = this.theme.resolve(this.session.settingsManager);
		if (JSON.stringify(this.lastMeta?.theme) !== JSON.stringify(next)) this.sendMeta(next);
	}

	/** `SessionUI.setTheme` and `theme.set`: applies `name` in this process and tells the client. */
	setTheme(name: string, save: boolean): { success: boolean; error?: string } {
		const result = applyTheme(name);
		if (!result.success) return result;
		if (save) this.session.settingsManager.setTheme(name);
		this.theme.preview = save ? undefined : name;
		this.sendMeta();
		return result;
	}

	/** Binds the current session's features to the client (`terminal-client` mode); never before `hello`. */
	async bind(): Promise<void> {
		const ui = createClientUi({
			send: (frame) => this.send(frame),
			pending: this.pending,
			signal: this.uiAbort.signal,
			holds: this.holds,
			setStatus: (key, text, tone) => this.footer.setStatus(key, text, tone),
			setFooterState: (state) => this.footer.setState(state),
			pickSession: (options) => this.pickers.pick(options),
			page: (view, opts) => showPage(this.dialogs, view, opts),
			setTheme: (name) => this.setTheme(name, false),
			keybindings: () => this.keybindings,
		});
		this.clientUi = ui;
		await this.session.bindFeatures({
			mode: "terminal-client",
			uiContext: ui.ui,
			commandContextActions: bridgeCommandActions(this),
			// The client ends on SIGTERM (it restores the terminal first); the run in progress finishes before.
			shutdownHandler: () => {
				if (this.shutdownRequested) return;
				this.shutdownRequested = true;
				this.run(async () => {
					await this.session.waitForIdle();
					this.client.kill("SIGTERM");
				});
			},
			onError: (error) => this.notice(`Feature error (${error.source}): ${error.error}`, "error"),
		});
		// The features may have added themes as they started (the caller resends `host.meta` when that matters).
		registerSessionThemes(this.session);
		this.commands.follow(this.session);
		// With the features bound their errors are heard: a completer that failed for the menu is said now.
		this.commands.refresh(this.session);
	}

	/** Runs a session switch whose rebind starts the new session for `reason`. */
	async expect<T>(reason: StartupReason, run: () => Promise<T>): Promise<T> {
		this.nextReason = reason;
		try {
			return await run();
		} finally {
			this.nextReason = undefined;
		}
	}

	/** After `/new`, resume, fork, clone or import replaced the session (`setRebindSession`). */
	async rebind(): Promise<void> {
		this.stream.close();
		this.reason = this.nextReason ?? "resume";
		this.startup = undefined;
		this.resetFeatureUi();
		this.footer.rebind(this.session, this.runtime.cwd);
		await this.bind();
		this.sendMeta();
		this.sendCommands();
		await this.connect();
		// The new session's queues, with what was carried over.
		this.queue.follow(this.session);
		this.queue.publish();
	}

	/** Opens the connection on the current session (`ClientStream`); resolves once its snapshot went out. */
	connect(): Promise<void> {
		return this.stream.connect();
	}

	/**
	 * The client lost track of what it was sent (a frame did not decode, the stream had a gap) and dropped its cursor: a
	 * fresh snapshot, every host frame again, and each open dialog under its id, in case its request was the lost frame.
	 */
	resync(): void {
		this.run(async () => {
			await this.connect();
			this.sendMeta();
			this.sendCommands();
			this.send(this.footer.frame());
			this.queue.publish();
			for (const request of this.asked.open()) this.send({ type: "ui.request", request });
		});
	}

	/** Ends what the bridge holds for the client: open dialogs close with their defaults, the stream and footer stop. */
	close(): void {
		if (this.uiAbort.signal.aborted) return;
		this.uiAbort.abort();
		this.pendingDialogs.cancelAll();
		this.holds.clear();
		clearTimeout(this.redrawTimer);
		this.redrawTimer = undefined;
		this.stopBeat();
		this.stream.close();
		this.queue.dispose();
		this.footer.dispose();
		this.commands.dispose();
		setItemClicksIntercepted(false);
	}
}
