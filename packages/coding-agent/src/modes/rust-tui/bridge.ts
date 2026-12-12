/**
 * The bridge's live state for one client (`crates/octocode-tui/WIRE.md` §3): the features bound in `terminal-client`
 * mode with the client-mode `SessionUI`, the application connection it forwards (opened with the terminal's origin), the
 * host frames, and the rebind and resync rules. `index.ts` owns the process lifecycle around it; `requests.ts` answers
 * the client's frames.
 */

import { createHash } from "node:crypto";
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
import { getWarningRegistry } from "../../core/application/warnings.ts";
import { reportSessionStartupWarnings } from "../../core/startup/session-warnings.ts";
import type { ApplicationHandle } from "../../core/application/handle.ts";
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
import { SessionPickers } from "./pick-session.ts";
import { ClientStream } from "./stream.ts";
import { followSessionBeat } from "./beat.ts";
import { ClientSize } from "./client-size.ts";
import { BridgeQueue } from "./queue.ts";
import { bindClientFeatures, clearFeatureUi, resetSessionIsolation, syncMotionSettings } from "./bind.ts";
import { type ClientUi, statusRequest, uiRequest } from "./session-ui.ts";
import { bridgeCommandActions } from "./surfaces.ts";
import { BackgroundTasks, shareRunningTask } from "./tasks.ts";
import { type ClientTheme, ClientThemeState, registerSessionThemes } from "./theme.ts";
import { type TerminalClient, TransportClosedError } from "./transport.ts";

type NoticeLevel = "info" | "warning" | "error";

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
	private sessionAbort = new AbortController();
	get sessionSignal(): AbortSignal {
		return AbortSignal.any([this.uiAbort.signal, this.sessionAbort.signal]);
	}
	readonly footer: BridgeFooter;
	readonly pickers: SessionPickers;
	/** The session's queues and the input the bridge holds (`host.queue`). */
	readonly queue: BridgeQueue;
	/** What the client was shown, which is all `open` opens: every frame is recorded where it is written (`write`). */
	readonly sent = new SentText();
	readonly dialogs: DialogPorts;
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
	/** The CLI's `--verbose`: the startup header shows whatever `quietStartup` says. */
	private readonly verbose: boolean;
	private readonly stopWarnings: () => void;

	constructor(runtime: AgentSessionRuntime, client: TerminalClient, hello: TerminalHello, verbose = false) {
		this.runtime = runtime;
		this.client = client;
		this.verbose = verbose;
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
				if (name !== this.lastMeta?.sessionName) this.sendMeta();
			},
		);
		this.footer.countProviders(runtime.session);
		// The startup summary follows the warnings registry: a late report or a resolve is a new `host.meta`.
		this.stopWarnings = getWarningRegistry().onChange(() => {
			if (this.greeted && !this.rebinding && !this.uiAbort.signal.aborted) this.refreshMeta();
		});
		this.dialogs = {
			pending: this.pending,
			signal: this.uiAbort.signal,
			request: (request) => this.tasks.track(this.write({ type: "ui.request", request })),
			dismiss: (id) => this.tasks.track(this.write({ type: "ui.dismiss", id })),
		};
		this.pickers = new SessionPickers(
			this.dialogs,
			() => this.session.sessionManager,
			(name) => this.session.setSessionName(name),
		);
		this.queue = new BridgeQueue(this);
		this.stream = new ClientStream({
			write: (frame) => this.write(frame),
			session: () => this.session,
			closed: () => this.closed,
			run: (work) => this.run(work),
			resynced: () => this.queue.publish(),
		});
		// Clicks on drawn links reach the host (`open`): backlog ids are links.
		setItemClicksIntercepted(true);
		this.rebindBeat();
	}

	private readonly size = new ClientSize();
	private stopBeat: (() => void) | undefined;
	private rebinding = false;

	private rebindBeat(): void {
		this.stopBeat?.();
		this.stopBeat = followSessionBeat(
			this.session,
			() => this.session.isStreaming,
			(frame) => this.send(frame),
		);
	}

	get columns(): number {
		return this.size.columns;
	}

	get rows(): number {
		return this.size.rows;
	}

	setSize(columns: number, rows: number): void {
		this.size.set(columns, rows);
	}

	/** The theme the client shows changed (its terminal's appearance or colours, a setting): the host's own theme follows. */
	private themeMoved(): void {
		const name = this.lastMeta?.theme?.name;
		if (name) applyTheme(name);
	}

	get session(): AgentSession {
		return this.runtime.session;
	}

	get port(): ApplicationHandle {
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

	/** Sends a frame; dropped once the client has gone (a channel refusal too: listeners must never throw). */
	send(frame: TerminalHostFrame): void {
		if (this.closed) return;
		try {
			this.tasks.track(this.write(frame));
		} catch (error) {
			if (!(error instanceof TransportClosedError)) throw error;
		}
	}

	private write(frame: TerminalHostFrame): Promise<void> {
		assertHostFrame(frame);
		this.sent.record(frame, this.runtime.cwd);
		if (frame.type === "ui.request") this.asked.sent(frame.request);
		return this.client.send(frame);
	}

	notice(message: string, level: NoticeLevel = "info"): void {
		if (level === "warning" || level === "error") {
			const [title = "", ...detail] = message.split("\n").filter((line) => line.trim());
			getWarningRegistry().report({
				id: `notice:${level}:${createHash("sha1").update(message).digest("hex").slice(0, 12)}`,
				source: "notice",
				severity: level,
				title: title.slice(0, 300),
				detail,
			});
		}
		this.send(uiRequest({ method: "notify", message, notifyType: level }));
	}

	status(message: string): void {
		this.send(statusRequest(message));
	}

	run(work: () => Promise<void>): void {
		this.tasks.track(work());
	}

	/** A failure no handler expected: kept for the exit report and shown while the client runs. */
	fault(error: unknown): void {
		if (error instanceof TransportClosedError) return;
		this.faults.push(error instanceof Error ? error : new Error(String(error)));
		this.notice(`Terminal bridge error: ${errorMessage(error)}`, "error");
	}

	settle(limitMs: number): Promise<void> {
		return this.tasks.settle(limitMs);
	}

	/** The handshake's answer (WIRE.md §3): `host.meta` (the settings are in it), then `host.commands`. */
	greet(): void {
		syncMotionSettings(this.session);
		registerSessionThemes(this.session);
		this.sendMeta();
		this.sendCommands();
		this.greeted = true;
		// Inside tmux, passthrough and the attached terminal come from tmux: `host.meta` goes again once they are known.
		this.run(() => primeTmuxCaches().then(() => this.refreshMeta()));
	}

	sendMeta(theme?: ClientTheme): void {
		this.publishMeta(this.metaFrame(theme));
	}

	private refreshMeta(): void {
		const next = this.metaFrame();
		if (JSON.stringify(next) !== JSON.stringify(this.lastMeta)) this.publishMeta(next);
	}

	/** Sends `meta`; a theme that failed to load is said. */
	private publishMeta(meta: TerminalHostMeta): void {
		const themeMoved = JSON.stringify(meta.theme) !== JSON.stringify(this.lastMeta?.theme);
		this.lastMeta = meta;
		this.send(meta);
		if (themeMoved) this.themeMoved();
		this.showThemeFailure();
	}

	beginNotices(): void {
		this.theme.beginNotices();
		this.showThemeFailure();
	}

	/** The theme the setting names did not load when it was last resolved: say so once. */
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
			warnings: getWarningRegistry().list(),
		});
	}

	settingsChanged(): void {
		syncMotionSettings(this.session);
		this.refreshMeta();
		this.port.refreshFacts();
	}
	sendCommands(): void {
		this.commands.sendNow(this.session);
	}
	resetFeatureUi(): void {
		clearFeatureUi(this, this.clientUi);
	}
	afterReload(): void {
		this.keybindings = KeybindingsManager.create();
		this.reason = "reload";
		this.startup = undefined;
		syncMotionSettings(this.session);
		registerSessionThemes(this.session);
		this.sendMeta();
		this.sendCommands();
		reportSessionStartupWarnings(this.session);
	}
	refreshTheme(): void {
		const next = this.theme.resolve(this.session.settingsManager);
		if (JSON.stringify(this.lastMeta?.theme) !== JSON.stringify(next)) this.sendMeta(next);
	}
	setTheme(name: string, save: boolean): { success: boolean; error?: string } {
		const result = this.theme.apply(name, save ? this.session.settingsManager : undefined);
		if (result.success) this.sendMeta();
		return result;
	}
	async bind(): Promise<void> {
		await bindClientFeatures(this, bridgeCommandActions(this), (ui) => {
			this.clientUi = ui;
			if (this.size.known) void ui.extension.handle({ type: "terminal.size", columns: this.columns, rows: this.rows });
		});
	}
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
		this.rebinding = true;
		try {
			this.stream.close();
			this.sessionAbort.abort();
			this.sessionAbort = new AbortController();
			this.reason = this.nextReason ?? "resume";
			this.startup = undefined;
			resetSessionIsolation(this, this.asked);
			this.resetFeatureUi();
			this.rebindBeat();
			syncMotionSettings(this.session);
			this.footer.rebind(this.session, this.runtime.cwd);
			await this.bind();
			reportSessionStartupWarnings(this.session);
		} finally {
			this.rebinding = false;
		}
		this.sendMeta();
		this.sendCommands();
		await this.connect();
		this.queue.follow(this.session);
		this.queue.publish();
	}

	connect(): Promise<void> {
		return this.stream.connect();
	}

	private readonly refreshClient = shareRunningTask(async () => {
		await this.connect();
		if (this.closed) return;
		this.sendMeta();
		this.sendCommands();
		this.send(this.footer.frame());
		this.queue.publish();
		for (const request of this.asked.open()) this.send({ type: "ui.request", request });
	});
	/** Concurrent resync notices share one snapshot refresh and its backpressure. */
	resync(): Promise<void> {
		return this.refreshClient();
	}

	/** Ends what the bridge holds for the client: open dialogs close with their defaults, the stream and footer stop. */
	close(): void {
		if (this.uiAbort.signal.aborted) return;
		this.sessionAbort.abort();
		this.uiAbort.abort();
		this.stopWarnings();
		this.pendingDialogs.cancelAll();
		this.holds.clear();
		this.stopBeat?.();
		this.stream.close();
		this.queue.dispose();
		this.footer.dispose();
		this.commands.dispose();
		setItemClicksIntercepted(false);
	}
}
