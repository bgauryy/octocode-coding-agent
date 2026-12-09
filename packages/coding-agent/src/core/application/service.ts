import { terminalCommandsFor } from "./terminal-commands.ts";
import { randomUUID } from "node:crypto";
import {
	type ApplicationCommand,
	type ApplicationConnection,
	type ApplicationCursor,
	type ApplicationEvent,
	type ApplicationMessage,
	type ApplicationAsset,
	type ApplicationAssetInput,
	type ApplicationAssetPayload,
	type ApplicationHistory,
	type ApplicationReceipt,
	type ApplicationSnapshot,
	type LocalApplicationPort,
	type ApplicationOperation,
	type ApplicationOperationArgs,
	type ApplicationOperationResult,
	type ApplicationNoticeLevel,
	type WarningsSnapshot,
} from "@octocodeai/octocode-contracts";
import type { AgentSessionEvent } from "../agent-session/types.ts";
import { type ApplicationOperations, type ApplicationSession, invokeOperation } from "./session-port.ts";
import { acceptApplicationCommand, type CommandOrigin, type RecordingCommand } from "./service/accept.ts";
import { RustProjectionShadow } from "./service/shadow.ts";
import { ApplicationTranscript } from "./transcript.ts";
import { applicationSnapshot } from "./snapshot.ts";
import { contentUnavailableError, projectSessionEvent, SessionStatusTracker } from "./service/lifecycle.ts";
import { applicationModel } from "./service/model.ts";
import { SessionFacts } from "./service/facts.ts";
import { SessionSync } from "./service/session-sync.ts";
import { acceptApplicationEvent, createApplicationState, initialApplicationState } from "./state.ts";
import { readOnlyApplicationState } from "./service/state-source.ts";
import { ApplicationActivities } from "./service/activities.ts";
import { ApplicationDelivery, type ListenerErrorHandler, type NativeListener } from "./service/delivery.ts";
import { ContextSource } from "./service/context-source.ts";
import { getWarningRegistry } from "./warnings.ts";
import { ApplicationFrameStream } from "./service/stream.ts";
import type { StreamHint } from "./service/wire.ts";
import type { ApplicationReceiptStore, ToolOutputProjector } from "./service/types.ts";

export type { ApplicationReceiptStore, ToolOutputProjector } from "./service/types.ts";

type Method = ApplicationOperation<ApplicationOperations>;
type Args<K extends Method> = ApplicationOperationArgs<ApplicationOperations, K>;
type Result<K extends Method> = ApplicationOperationResult<ApplicationOperations, K>;
export class ApplicationService implements LocalApplicationPort<AgentSessionEvent, ApplicationOperations> {
	private readonly state = createApplicationState();
	/** The state a view follows; reading it attaches the port like any other observer. */
	readonly stateSource = readOnlyApplicationState(this.state, () => {
		if (!this.disposed) this.attach();
	});
	private readonly transcript = new ApplicationTranscript(this.state, () => this.session);
	private readonly activities = new ApplicationActivities(this.transcript.assets, this.state);
	private readonly delivery = new ApplicationDelivery(this.state, () => this.snapshot());
	private readonly source = new ContextSource();
	private readonly status = new SessionStatusTracker();
	private readonly facts = new SessionFacts(() => this.session, this.state);
	setToolOutputProjector(project: ToolOutputProjector): () => void {
		this.assertOpen();
		let active = true;
		let remove: (() => void) | undefined;
		this.delivery.run(() => {
			if (active && !this.disposed) remove = this.transcript.setProjector(project, () => this.invalidateReplay());
		});
		return () => {
			active = false;
			this.delivery.run(() => {
				if (!this.disposed) remove?.();
			});
		};
	}
	private invalidateReplay(): void {
		this.stream.restart(false);
		this.stream.resync("overflow");
		this.delivery.notify();
	}

	/** Registered by the interactive host for its local workspace page. */
	get terminalCommands() {
		return terminalCommandsFor(this.session);
	}
	private receiptStore?: ApplicationReceiptStore;
	private readonly recording = new Map<string, RecordingCommand>();
	setReceiptStore(store: ApplicationReceiptStore): void {
		this.receiptStore = store;
	}
	private get currentSession(): string {
		return this.state.getState().sessionId;
	}
	private unsubscribe?: () => void;
	/** Whether the projection follows the session: from the first observer on (`attach`). */
	private following = false;
	private readonly stream = new ApplicationFrameStream(() => this.currentSession);
	private disposed = false;
	private readonly sync = new SessionSync({
		session: () => this.session,
		state: this.state,
		transcript: this.transcript,
		activities: this.activities,
		source: this.source,
		facts: this.facts,
		stream: this.stream,
		following: () => this.following,
		disposed: () => this.disposed,
		project: (event) => this.project(event),
		publish: (event) => void this.publish(event),
		safely: (work) => this.safely(work),
		syncFacts: () => this.syncFacts(),
	});

	private readonly session: ApplicationSession;
	private readonly onDispose?: (service: ApplicationService) => void;
	constructor(session: ApplicationSession, onDispose?: (service: ApplicationService) => void) {
		this.onDispose = onDispose;
		this.session = session;
		this.shadow = RustProjectionShadow.create(
			session.sessionId,
			(name) => this.session.getToolRenderers?.(name)?.display,
			(error) => process.emitWarning(`${error.message} (shadow stopped)`),
		);
		this.state.setState({ sessionId: session.sessionId, model: applicationModel(session) });
		this.source.reset(session);
		this.stopWarnings = this.warnings.onChange(() => this.announceWarnings());
	}
	/** The process's warnings registry (`WarningRegistry`): reporters add to it, this port tells its views when it changes. */
	readonly warnings = getWarningRegistry();
	private readonly stopWarnings: () => void;
	private announceWarnings(): void {
		if (this.disposed) return;
		this.delivery.run(() => {
			const activity = this.activities.warningsChanged(this.warnings.revision);
			this.publish({ type: "session.activity", activity });
		});
	}
	/** The warnings list a page reads after `warningsChanged` moved (`WARNINGS_ACTIVITY_KIND`). */
	readWarnings(sessionId?: string): WarningsSnapshot {
		this.assertOpen(sessionId);
		return this.warnings.snapshot();
	}
	get sessionId(): string {
		return this.session.sessionId;
	}
	start(): void {
		this.attach();
	}
	/**
	 * Follow the session from `start` or the first observer on (a view, a subscriber, a command, a snapshot): until then
	 * session events project nothing (a subagent's port, which the registry does not start), and attaching builds the
	 * projection from the session as it is then, as for a port opened on a running session.
	 */
	private attach(): void {
		if (this.disposed) throw new Error("Application service is closed");
		if (!this.unsubscribe) {
			this.delivery.run(() => {
				if (this.following || this.disposed) return;
				this.checkSession();
				this.source.reset(this.session);
				this.sync.seedActivities();
				if (this.session.isStreaming && !this.state.getState().runId)
					this.state.setState({ runId: randomUUID(), streaming: true });
				this.sync.hydrate(true);
				this.shadow?.hydrate([...this.session.messages]);
				this.following = true;
				this.syncFacts();
			});
		}
		this.unsubscribe ??= this.session.subscribe((event) =>
			this.delivery.runForSession(this.session, () => {
				if (this.disposed) return;
				this.checkSession();
				this.syncFacts(event);
				if (this.shadow) this.projectShadowed(event);
				else this.safely(() => this.project(event));
				this.delivery.notifyNative(event);
			}),
		);
	}
	private safely(work: () => void): void {
		try {
			work();
		} catch (error) {
			this.publish(contentUnavailableError(error));
		}
	}
	/** Catches the projection up with the session (`SessionSync.check`). */
	private checkSession(): void {
		this.sync.check();
	}
	/** Publish changed facts (model, spend, quota, models) while a listener or view follows them; else the check waits. */
	private syncFacts(event?: AgentSessionEvent): void {
		if (this.disposed) return;
		if (this.delivery.followed() || this.stream.open)
			this.safely(() => this.facts.sync((change) => this.publish(change), event));
		else this.facts.hold(event);
	}
	/** Before a view reads or starts following the facts: the check they waited for (`syncFacts`). */
	private catchUpFacts(): void {
		this.delivery.run(() => {
			if (!this.disposed) this.safely(() => this.facts.catchUp((change) => this.publish(change)));
		});
	}
	publishDomain(event: ApplicationEvent): void {
		if (this.disposed) throw new Error("Application service is closed");
		const sessionId = this.sessionId;
		this.delivery.run(() => {
			if (sessionId === this.sessionId) this.publish(event);
		});
	}
	/** Shows a notice the session's UI showed (`ApplicationActivities.notice`); an identical one sent just before is dropped. */
	publishNotice(text: string, level: ApplicationNoticeLevel): void {
		if (this.disposed) throw new Error("Application service is closed");
		this.delivery.run(() => {
			const activity = this.activities.notice(text, level);
			if (activity) this.publish({ type: "session.activity", activity });
		});
	}
	/** False once publishing closed the service. */
	private publish(received: ApplicationEvent, hint?: StreamHint): boolean {
		if (this.disposed) return false;
		this.checkSession();
		acceptApplicationEvent(this.state, received);
		const event =
			received.type === "tool.started" || received.type === "tool.progress" || received.type === "tool.completed"
				? this.transcript.acceptTool(received)
				: received;
		this.captured?.push(event);
		this.stream.emit(event, hint);
		this.delivery.notify(event);
		return !this.disposed;
	}
	private snapshot(): ApplicationSnapshot {
		return applicationSnapshot(this.state.getState(), this.transcript, this.activities);
	}

	getSnapshot(): ApplicationSnapshot {
		this.assertOpen();
		this.attach();
		this.catchUpFacts();
		return this.snapshot();
	}
	subscribeState(listener: (snapshot: ApplicationSnapshot) => void, onError?: ListenerErrorHandler): () => void {
		this.assertOpen();
		this.attach();
		this.catchUpFacts();
		return this.delivery.subscribeState(listener, onError);
	}
	connect(options: { sessionId?: string; cursor?: ApplicationCursor } & CommandOrigin = {}): ApplicationConnection {
		this.attach();
		this.delivery.run(() => this.checkSession());
		this.catchUpFacts();
		if (options.sessionId && options.sessionId !== this.currentSession) throw new Error("Session changed");
		const boundSession = this.currentSession;
		return this.stream.openConnection({
			cursor: options.cursor,
			snapshot: () => this.snapshot(),
			isCurrentSession: () => this.sessionId === boundSession,
			execute: (command) => this.execute(command, { origin: options.origin }),
		});
	}
	/** The same semantic events consumed by remote interfaces, delivered synchronously for terminal rendering. */
	subscribe(listener: (event: ApplicationEvent) => void, onError?: ListenerErrorHandler): () => void {
		this.attach();
		this.catchUpFacts();
		return this.delivery.subscribe(listener, onError);
	}
	normalizeMessage(message: unknown, id?: string): ApplicationMessage {
		this.assertOpen();
		let normalized: ApplicationMessage | undefined;
		this.safely(() => {
			normalized = this.transcript.normalize(message, id);
		});
		return normalized ?? this.transcript.unavailable(message, id);
	}
	readAsset(id: string, sessionId?: string): ApplicationAssetPayload | undefined {
		this.assertOpen(sessionId);
		return this.transcript.assets.get(id);
	}
	uploadAsset(input: ApplicationAssetInput, sessionId?: string): ApplicationAsset {
		this.assertOpen(sessionId);
		return this.transcript.assets.upload(input);
	}
	history(
		options: { before?: string; activityBefore?: string; limit?: number; sessionId?: string } = {},
	): ApplicationHistory {
		this.assertOpen(options.sessionId);
		this.attach();
		return { ...this.transcript.history(options), ...this.activities.history(options) };
	}
	private assertOpen(sessionId?: string): void {
		if (this.disposed) throw new Error("Application service is closed");
		if (sessionId !== undefined && sessionId !== this.session.sessionId) throw new Error("Session changed");
		this.delivery.run(() => {
			if (!this.disposed) this.checkSession();
		});
	}
	subscribeNative(listener: NativeListener, onError?: ListenerErrorHandler): () => void {
		this.attach();
		return this.delivery.subscribeNative(listener, onError);
	}
	invoke<K extends Method>(operation: K, ...args: Args<K>): Result<K> {
		if (this.disposed) throw new Error("Application service is closed");
		if (operation === "runUserBash")
			return this.runUserBash(...(args as unknown as Args<"runUserBash">)) as unknown as Result<K>;
		return invokeOperation(this.session, operation, args);
	}
	/**
	 * A user `!` command: while it runs, its live output names the command, so a view draws the command's card from the
	 * moment it starts (`onStart`) until the command ends; a streaming run records the
	 * result only when the run ends.
	 */
	private runUserBash(...[command, options = {}]: Args<"runUserBash">): Result<"runUserBash"> {
		const id = options.id ?? randomUUID();
		this.activities.shellStarted(id, command, options.excludeFromContext === true);
		const onStart = (): void => {
			options.onStart?.();
			this.publishShell(() => this.activities.project({ type: "bash_execution_update", id, delta: "" }));
		};
		const running = invokeOperation(this.session, "runUserBash", [command, { ...options, id, onStart }]);
		void running.then(
			(result) => this.publishShell(() => this.activities.shellEnded(id, result)),
			() => this.publishShell(() => this.activities.shellEnded(id)),
		);
		return running;
	}
	/** Publishes the user command activity `change` makes; nothing once the service closed. */
	private publishShell(change: () => ReturnType<ApplicationActivities["shellEnded"]>): void {
		if (this.disposed) return;
		this.delivery.run(() => {
			const activity = change();
			if (activity) this.publish({ type: "session.activity", activity });
		});
	}
	/** A connection's or caller's `origin` decides the command's authority (`CommandOrigin`). */
	async execute(command: ApplicationCommand, options: CommandOrigin = {}): Promise<ApplicationReceipt> {
		this.attach();
		return acceptApplicationCommand(command, {
			origin: options.origin,
			state: this.state,
			assets: this.transcript.assets,
			session: this.session,
			receiptStore: this.receiptStore,
			recording: this.recording,
			deliver: (work) =>
				this.delivery.request(() => {
					this.attach();
					this.checkSession();
					return work();
				}),
			currentSession: () => this.currentSession,
			isOpen: () => !this.disposed,
			sessionId: () => this.sessionId,
			publish: (event) => this.publish(event),
			publishDomain: (event) => this.publishDomain(event),
			reportFailure: (error) => this.delivery.reportFailure(error),
			syncFacts: () => this.delivery.run(() => this.syncFacts()),
		});
	}
	/** The Rust projection run beside this one (`OCTOCODE_PROJECTION_SHADOW=1`); this projection stays authoritative. */
	private readonly shadow?: RustProjectionShadow;
	/** The events published while the shadow's event is projected; only set when a shadow runs. */
	private captured?: ApplicationEvent[];
	private projectShadowed(event: AgentSessionEvent): void {
		this.captured = [];
		try {
			this.safely(() => this.project(event));
			this.shadow?.compare(event, this.captured);
		} finally {
			this.captured = undefined;
		}
	}
	private project(event: AgentSessionEvent): void {
		projectSessionEvent(event, {
			transcript: this.transcript,
			activities: this.activities,
			status: this.status,
			state: this.state.getState(),
			isDisposed: () => this.disposed,
			publish: this.publish.bind(this),
			emitStream: this.stream.emit.bind(this.stream),
		});
	}
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopWarnings();
		this.delivery.close();
		this.stream.closeConnections();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.transcript.clear();
		this.activities.clear();
		this.state.setState(initialApplicationState(this.sessionId));
		this.stream.clear();
		this.source.clear();
		this.receiptStore = undefined;
		this.onDispose?.(this);
	}
}
