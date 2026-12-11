import { randomUUID } from "node:crypto";
import {
	type ApplicationAsset,
	type ApplicationAssetInput,
	type ApplicationAssetPayload,
	type ApplicationCommand,
	type ApplicationConnection,
	type ApplicationCursor,
	type ApplicationEvent,
	type ApplicationHistory,
	type ApplicationMessage,
	type ApplicationNoticeLevel,
	type ApplicationOperation,
	type ApplicationOperationArgs,
	type ApplicationOperationResult,
	type ApplicationReceipt,
	type ApplicationSnapshot,
	type LocalApplicationPort,
	type WarningsSnapshot,
} from "@octocodeai/octocode-contracts";
import type { AgentSessionEvent } from "../agent-session/types.ts";
import {
	type ApplicationProjection,
	type ProjectionDisplay,
	type ProjectionStep,
	loadRustCoreNapi,
} from "../rust-core/napi-bridge.ts";
import { type ApplicationOperations, type ApplicationSession } from "./session-port.ts";
import { acceptApplicationCommand, type CommandOrigin, type RecordingCommand } from "./service/accept.ts";
import { applicationModel } from "./service/model.ts";
import { projectionJson } from "./service/host-output.ts";
import { SessionFacts } from "./service/facts.ts";
import { ApplicationDelivery, type ListenerErrorHandler, type NativeListener } from "./service/delivery.ts";
import {
	contentUnavailableError,
	dispatchProjectedStep,
	invokeProjected,
	type HistoryOptions,
	normalizeProjectedMessage,
	projectionDisplay,
	ProjectorRegistry,
	projectedHistory,
	reprojectAll,
	readProjectedAsset,
	syncProjectedSession,
	uploadProjectedAsset,
} from "./service/rust-helpers.ts";
import { secretAwareAddon } from "../session-manager/codec.ts";
import { emptyStep, ProjectionLane } from "./service/lane.ts";
import { RustFrameStream } from "./service/rust-stream.ts";
import { SlimFeed, withoutPartial } from "./service/slim-feed.ts";
import { countedApplicationState } from "./service/state-source.ts";
import type { ApplicationStateSource } from "./state.ts";
import type { ApplicationReceiptStore, ToolOutputProjector } from "./service/types.ts";
import { createApplicationState, initialApplicationState } from "./state.ts";
import { terminalCommandsFor } from "./terminal-commands.ts";
import { getWarningRegistry } from "./warnings.ts";

type Method = ApplicationOperation<ApplicationOperations>;
type Args<K extends Method> = ApplicationOperationArgs<ApplicationOperations, K>;
type Result<K extends Method> = ApplicationOperationResult<ApplicationOperations, K>;

/**
 * The application port of a session whose frames, events, transcript and activities the Rust projection makes
 * (`ApplicationProjection`). The host keeps what needs the session and user code: it feeds session events to the
 * projection (slim deltas), builds the context it hands over (`syncContext`), mirrors the state the projection
 * reports (`stateSource`), runs the output projector and the tools' own `display()` when Rust asks, and keeps the
 * listeners' and views' queues over the lines Rust writes.
 */
export class RustApplicationService implements LocalApplicationPort<AgentSessionEvent, ApplicationOperations> {
	private readonly state = createApplicationState();
	private readonly counted = countedApplicationState(this.state, () => {
		if (!this.disposed) this.attach();
	});
	/** The state a view follows; reading it attaches the port like any other observer. */
	readonly stateSource: ApplicationStateSource = this.counted.source;
	private readonly projection: ApplicationProjection;
	private readonly stream: RustFrameStream;
	private readonly delivery = new ApplicationDelivery(this.state, () => this.snapshot());
	private readonly facts: SessionFacts;
	private readonly feed = new SlimFeed();
	private readonly display: ProjectionDisplay;
	private readonly projectors = new ProjectorRegistry();
	/** The messages array the projection was last built from: another one means the context was rebuilt. */
	private context: unknown;
	private receiptStore?: ApplicationReceiptStore;
	private readonly recording = new Map<string, RecordingCommand>();
	private unsubscribe?: () => void;
	private attached = false;
	private disposed = false;
	private readonly session: ApplicationSession;
	private readonly onDispose?: (service: RustApplicationService) => void;
	readonly warnings = getWarningRegistry();
	private readonly stopWarnings: () => void;
	private readonly lane: ProjectionLane;
	private snapshot = (): ApplicationSnapshot => JSON.parse(this.projection.snapshot()) as ApplicationSnapshot;

	constructor(session: ApplicationSession, onDispose?: (service: RustApplicationService) => void) {
		const addon = loadRustCoreNapi();
		if (!addon?.ApplicationProjection) throw new Error("The Rust core addon is missing (yarn build:rust)");
		this.session = session;
		this.onDispose = onDispose;
		this.projection = new addon.ApplicationProjection(session.sessionId ?? "", randomUUID(), false);
		this.lane = new ProjectionLane(this.projection, session, () =>
			this.delivery.run(() => this.safely(() => this.feedStep(emptyStep))),
		);
		this.stream = new RustFrameStream(this.projection, (error) => this.publish(contentUnavailableError(error)));
		this.facts = new SessionFacts(() => this.session, this.state);
		this.display = projectionDisplay((name) => this.session.getToolRenderers?.(name)?.display);
		this.state.setState({ sessionId: session.sessionId ?? "", model: applicationModel(session) });
		this.stopWarnings = this.warnings.onChange(() => this.announceWarnings());
	}

	/** Whether anything reads the events: a listener, a state subscriber or a state view. */
	private following(): boolean {
		return this.delivery.followed() || this.counted.hasViews();
	}

	private get currentSession(): string {
		return this.state.getState().sessionId;
	}

	get sessionId(): string {
		return this.session.sessionId;
	}

	/** Registers the output projector; the latest registration wins until it is removed, then the one before it. */
	setToolOutputProjector(project: ToolOutputProjector): () => void {
		this.assertOpen();
		return this.projectors.register(project, () => {
			this.delivery.run(() => {
				if (this.disposed) return;
				reprojectAll(this.projection, this.projectors, this.display, this.stream, (work) => this.safely(work));
				this.delivery.notify();
			});
		});
	}

	/** Registered by the interactive host for its local workspace page. */
	get terminalCommands() {
		return terminalCommandsFor(this.session);
	}

	setReceiptStore(store: ApplicationReceiptStore): void {
		this.receiptStore = store;
	}

	start(): void {
		this.attach();
	}

	/** The warnings list a page reads after `warningsChanged` moved. */
	readWarnings(sessionId?: string): WarningsSnapshot {
		this.assertOpen(sessionId);
		return this.warnings.snapshot();
	}

	private announceWarnings(): void {
		if (this.disposed) return;
		this.delivery.run(() => this.feedStep(() => this.projection.warningsChanged(this.warnings.revision)));
	}

	/** Follow the session from `start` or the first observer on; attaching builds the projection from the session then. */
	private attach(): void {
		if (this.disposed) throw new Error("Application service is closed");
		if (!this.unsubscribe) {
			this.delivery.run(() => {
				if (this.attached || this.disposed) return;
				this.attached = true;
				this.syncSession();
				if (this.session.isStreaming && !this.state.getState().runId) {
					const runId = randomUUID();
					this.state.setState({ runId, streaming: true });
					this.safely(() => this.projection.accept(JSON.stringify({ type: "run.started", runId })));
				}
				this.syncFacts();
			});
		}
		this.lane.open();
		this.unsubscribe ??= this.session.subscribe?.(
			(event) =>
				this.delivery.runForSession(this.session, () => {
					if (this.disposed) return;
					this.checkSession();
					this.syncFacts(event);
					this.safely(() => {
						const json = projectionJson(withoutPartial(this.feed.next(event)));
						this.feedStep(() => this.projection.receive(json, this.display, this.projectors.callback));
					});
					this.delivery.notifyNative(event);
				}),
			{ deltas: false },
		);
	}

	private safely(work: () => void): void {
		try {
			work();
		} catch (error) {
			this.publish(contentUnavailableError(error));
		}
	}

	/** Hands the projection what Rust asks of the host and delivers what a step produced; it redacts with the credentials registered so far. */
	private feedStep(step: () => ProjectionStep): void {
		secretAwareAddon();
		this.projection.setNow(Date.now());
		const listening = this.delivery.followed();
		this.projection.listen(listening);
		for (const next of [this.lane.drain(), step()])
			if (next) dispatchProjectedStep(next, this.stream, this.state, this.delivery, listening);
	}

	/** Catches the projection up with the session when its context array or session changed. */
	private checkSession(): void {
		if (this.currentSession === this.session.sessionId && this.context === this.session.messages) return;
		this.syncSession();
	}

	private syncSession(): void {
		this.context = this.session.messages;
		this.safely(() => {
			syncProjectedSession({
				session: this.session,
				currentSession: this.currentSession,
				attached: this.attached,
				state: this.state,
				facts: this.facts,
				projection: this.projection,
				display: this.display,
				project: this.projectors.callback,
				feedStep: (step) => this.feedStep(step),
				onError: (error) => void this.publish(contentUnavailableError(error)),
			});
		});
		if (this.attached) this.syncFacts();
	}

	private syncFacts(event?: AgentSessionEvent): void {
		if (this.disposed) return;
		if (this.following() || this.stream.open)
			this.safely(() => this.facts.sync((change) => this.publish(change), event));
		else this.facts.hold(event);
	}
	private catchUpFacts(): void {
		this.delivery.run(() => {
			if (!this.disposed) this.safely(() => this.facts.catchUp((change) => this.publish(change)));
		});
	}
	refreshFacts(): void {
		if (!this.disposed) this.delivery.run(() => this.syncFacts());
	}
	publishDomain(event: ApplicationEvent): void {
		if (this.disposed) throw new Error("Application service is closed");
		const sessionId = this.sessionId;
		this.delivery.run(() => {
			if (sessionId === this.sessionId) this.publish(event);
		});
	}

	/** Shows a notice the session's UI showed; an identical one sent just before is dropped. */
	publishNotice(text: string, level: ApplicationNoticeLevel): void {
		if (this.disposed) throw new Error("Application service is closed");
		this.delivery.run(() => this.feedStep(() => this.projection.notice(text, level)));
	}

	/** False once publishing closed the service. */
	private publish(received: ApplicationEvent): boolean {
		if (this.disposed) return false;
		this.checkSession();
		this.feedStep(() => this.projection.publish(JSON.stringify(received)));
		return !this.disposed;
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

	/** A session message as the application shows it, under `id` when the caller knows it. */
	normalizeMessage(message: unknown, id?: string): ApplicationMessage {
		this.assertOpen();
		return normalizeProjectedMessage(this.projection, message, id, this.display, this.projectors.callback);
	}

	readAsset(id: string, sessionId?: string): ApplicationAssetPayload | undefined {
		this.assertOpen(sessionId);
		return readProjectedAsset(this.projection, id);
	}

	uploadAsset(input: ApplicationAssetInput, sessionId?: string): ApplicationAsset {
		this.assertOpen(sessionId);
		return uploadProjectedAsset(this.projection, input);
	}

	history(options: HistoryOptions = {}): ApplicationHistory {
		this.assertOpen(options.sessionId);
		this.attach();
		return projectedHistory(this.projection, options);
	}

	private assertOpen(sessionId?: string): void {
		if (this.disposed) throw new Error("Application service is closed");
		if (sessionId !== undefined && sessionId !== this.session.sessionId) throw new Error("Session changed");
		if (!this.attached) return;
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
		return invokeProjected(
			this.session,
			this.projection,
			(step) => {
				if (!this.disposed) this.delivery.run(() => this.feedStep(step));
			},
			operation,
			args,
		);
	}

	/** A connection's or caller's `origin` decides the command's authority (`CommandOrigin`). */
	async execute(command: ApplicationCommand, options: CommandOrigin = {}): Promise<ApplicationReceipt> {
		this.attach();
		return acceptApplicationCommand(command, {
			origin: options.origin,
			state: this.state,
			assets: { get: (id) => readProjectedAsset(this.projection, id) },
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
			publish: (event) => void this.publish(event),
			publishDomain: (event) => this.publishDomain(event),
			reportFailure: (error) => this.delivery.reportFailure(error),
			syncFacts: () => this.delivery.run(() => this.syncFacts()),
		});
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopWarnings();
		this.lane.close();
		this.delivery.close();
		this.stream.closeConnections();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.projection.clearActivities();
		this.projection.reset();
		this.state.setState(initialApplicationState(this.sessionId));
		this.stream.clear();
		this.receiptStore = undefined;
		this.onDispose?.(this);
	}
}
