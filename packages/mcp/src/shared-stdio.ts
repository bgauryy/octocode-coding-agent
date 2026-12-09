/**
 * Process-wide ref-counted sharing for identical stateless stdio MCP servers: one `SharedStdioHub`
 * owns an `McpServerConnection` and hands each session an independent `SharedStdioLease`.
 */

import { isDeepStrictEqual } from "node:util";
import type { CallToolResult, McpClient, McpRequestOptions, Tool as McpTool } from "./client/index.ts";
import type { OAuthChallenge } from "./client/oauth/index.ts";
import type { McpServerEntry } from "./config.ts";
import type { McpConnectionOptions } from "./connection-factory.ts";
import { callContext, detachCallContext, withCallContext } from "./elicitation-context.ts";
import type { McpServerLog } from "./log.ts";
import type { McpOAuthCredentialStore, McpOAuthSettings } from "./oauth.ts";
import type { McpServerConnection } from "./runtime.ts";
import { callWhileDownError, unavailableError, usesOAuth } from "./runtime/auth.ts";
import type { ServerState } from "./runtime/client.ts";
import type { McpTransportFactory } from "./runtime/transport.ts";
import type { McpServer } from "./server.ts";
import type { McpFeatureState } from "./state.ts";

/** Public contract of `McpServerConnection` that every shared lease implements. */
type PublicMcpServerConnection = Pick<McpServerConnection, keyof McpServerConnection>;

interface SharedStdioKey {
	entry: McpServerEntry;
	preparedLaunch: McpServerEntry;
	cwd: string;
	trusted: boolean;
	credentials: McpOAuthCredentialStore | undefined;
	createTransport: McpTransportFactory | undefined;
	logPath: string | undefined;
}

interface LeaseCallbacks {
	prepareLaunch: (entry: McpServerEntry, cwd: string) => McpServerEntry;
	onLaunch?: (connection: McpServerConnection, launched: McpServerEntry) => void;
	onTools: (connection: McpServerConnection) => void;
	onChange?: (connection: McpServerConnection) => void;
}

export interface AcquireSharedStdioOptions {
	state: McpFeatureState;
	server: McpServer;
	preparedLaunch: McpServerEntry;
	prepareLaunch: (entry: McpServerEntry, cwd: string) => McpServerEntry;
	createServerConnection: (options: McpConnectionOptions) => McpServerConnection;
	credentials: McpOAuthCredentialStore;
	providerToken?: (provider: string) => Promise<string | undefined>;
	log?: McpServerLog;
	onLaunch?: (connection: McpServerConnection, launched: McpServerEntry) => void;
	onTools: (connection: McpServerConnection) => void;
	onChange?: (connection: McpServerConnection) => void;
}

/** True when `server` uses stateless stdio without OAuth or session-owned `preset.dispose`. */
export function isShareableStdio(state: McpFeatureState, server: McpServer, preparedLaunch: McpServerEntry): boolean {
	return (
		"command" in server.entry.config &&
		"command" in preparedLaunch.config &&
		!usesOAuth(server.entry) &&
		!state.preset(server.entry)?.dispose
	);
}

function sameKey(a: SharedStdioKey, b: SharedStdioKey): boolean {
	return (
		a.cwd === b.cwd &&
		a.trusted === b.trusted &&
		a.credentials === b.credentials &&
		a.createTransport === b.createTransport &&
		a.logPath === b.logPath &&
		isDeepStrictEqual(a.entry, b.entry) &&
		isDeepStrictEqual(a.preparedLaunch, b.preparedLaunch)
	);
}

const hubsByName = new Map<string, SharedStdioHub[]>();

class SharedStdioLease implements PublicMcpServerConnection {
	readonly entry: McpServerEntry;
	challenge: OAuthChallenge | undefined = undefined;
	private readonly hub: SharedStdioHub;
	private readonly callbacks: LeaseCallbacks;
	private stopped = false;
	private closed = false;
	private closing: Promise<void> | undefined;
	private notifiedCatalog = false;

	constructor(hub: SharedStdioHub, entry: McpServerEntry, callbacks: LeaseCallbacks) {
		this.hub = hub;
		this.entry = entry;
		this.callbacks = callbacks;
	}

	private asConnection(): McpServerConnection {
		return this as unknown as McpServerConnection;
	}

	get state(): ServerState {
		return this.closed ? "closed" : this.stopped ? "disconnected" : this.hub.connection.state;
	}
	private get inactive(): boolean {
		return this.closed || this.stopped;
	}
	get error(): string | undefined {
		return this.inactive ? undefined : this.hub.connection.error;
	}
	get retriedAfterTimeout(): boolean {
		return this.inactive ? false : this.hub.connection.retriedAfterTimeout;
	}
	get clientError(): string | undefined {
		return this.inactive ? undefined : this.hub.connection.clientError;
	}
	get serverWarning(): string | undefined {
		return this.inactive ? undefined : this.hub.connection.serverWarning;
	}
	get tools(): McpTool[] {
		return this.inactive ? [] : this.hub.connection.tools;
	}
	get instructions(): string | undefined {
		return this.inactive ? undefined : this.hub.connection.instructions;
	}

	get name(): string {
		return this.entry.name;
	}
	get idle(): boolean {
		return this.hub.connection.idle;
	}
	get timeoutMs(): number {
		return this.hub.connection.timeoutMs;
	}
	get oauthUrl(): string | undefined {
		return undefined;
	}
	get isStopped(): boolean {
		return this.stopped;
	}
	oauthSettings(): McpOAuthSettings {
		return this.hub.connection.oauthSettings();
	}

	getClient(): Promise<McpClient> {
		const unavailable = unavailableError(this.entry, { stopped: this.stopped, closed: this.closed });
		if (unavailable) return Promise.reject(unavailable);
		const finish = (client: McpClient) => {
			if (!this.closed && !this.stopped && !this.notifiedCatalog && this.hub.connection.state === "connected") {
				this.notifyTools();
				this.notifyChange();
			}
			return client;
		};
		if (this.hub.connection.isStopped) {
			return this.hub
				.ensureUnstopped()
				.then(() => detachCallContext(() => this.hub.connection.getClient()))
				.then(finish);
		}
		return detachCallContext(() => this.hub.connection.getClient()).then(finish);
	}

	callTool(name: string, args: Record<string, unknown>, options: McpRequestOptions): Promise<CallToolResult> {
		const unavailable = unavailableError(this.entry, { stopped: this.stopped, closed: this.closed });
		if (unavailable) return Promise.reject(unavailable);
		const active = callContext(this);
		const run = () => this.hub.connection.callTool(name, args, options);
		const invoke = () => (active ? withCallContext(this.hub.connection, active.ctx, run) : run());
		return this.hub.connection.isStopped ? this.hub.ensureUnstopped().then(invoke) : invoke();
	}

	rejectWhileDown(): Error | undefined {
		const failure = callWhileDownError(this.entry, {
			state: this.state,
			error: this.error,
			stopped: this.stopped,
			closed: this.closed,
		});
		if (failure && this.state === "disconnected" && !this.stopped && !this.closed) {
			void this.getClient().catch(() => undefined);
		}
		return failure;
	}

	abortOpening(): void {
		if (!this.inactive && this.hub.activeLeaseCount === 1) this.hub.connection.abortOpening();
	}

	async reconnect(): Promise<void> {
		if (this.closed) {
			await this.getClient();
			return;
		}
		const wasStopped = this.stopped;
		this.stopped = false;
		if (this.hub.connection.state === "connected" && (wasStopped || this.hub.activeHealthyLeaseCount > 1)) {
			this.notifyTools();
			this.notifyChange();
			return;
		}
		await this.hub.reconnectUnderlying();
		if (!this.inactive && !this.notifiedCatalog && this.hub.connection.state === "connected") {
			this.notifyTools();
			this.notifyChange();
		}
	}

	async stop(): Promise<void> {
		if (this.inactive) return;
		this.stopped = true;
		this.notifiedCatalog = false;
		if (this.hub.activeHealthyLeaseCount === 0) await this.hub.stopUnderlying();
		this.callbacks.onTools(this.asConnection());
		this.callbacks.onChange?.(this.asConnection());
	}

	async signOut(): Promise<void> {}

	async close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		this.notifiedCatalog = false;
		this.callbacks.onTools(this.asConnection());
		this.callbacks.onChange?.(this.asConnection());
		this.closing = this.hub.release(this);
		return this.closing;
	}

	prepareLaunch(entry: McpServerEntry, cwd: string): McpServerEntry {
		return this.callbacks.prepareLaunch(entry, cwd);
	}
	notifyLaunch(launched: McpServerEntry): void {
		if (!this.inactive) this.callbacks.onLaunch?.(this.asConnection(), structuredClone(launched));
	}
	notifyTools(): void {
		if (this.inactive) return;
		this.notifiedCatalog = true;
		this.callbacks.onTools(this.asConnection());
	}
	notifyChange(): void {
		if (!this.inactive) this.callbacks.onChange?.(this.asConnection());
	}
}

class SharedStdioHub {
	readonly key: SharedStdioKey;
	readonly connection: McpServerConnection;
	private readonly leases = new Set<SharedStdioLease>();
	private lastLaunched: McpServerEntry;
	private opChain: Promise<void> = Promise.resolve();
	closed = false;

	constructor(key: SharedStdioKey, options: AcquireSharedStdioOptions) {
		this.key = key;
		this.lastLaunched = structuredClone(key.preparedLaunch);
		this.connection = detachCallContext(() =>
			options.createServerConnection({
				entry: structuredClone(key.entry),
				cwd: key.cwd,
				createTransport: key.createTransport
					? (entry, cwd, log) => detachCallContext(() => key.createTransport!(entry, cwd, log))
					: undefined,
				prepareLaunch: (entry, cwd) => {
					const lease = this.activeLease();
					return lease ? lease.prepareLaunch(entry, cwd) : structuredClone(this.key.preparedLaunch);
				},
				onLaunch: (_underlying, launched) => {
					this.lastLaunched = launched;
					this.key.preparedLaunch = structuredClone(launched);
					for (const lease of this.snapshotLeases()) lease.notifyLaunch(launched);
				},
				credentials: options.credentials,
				providerToken: options.providerToken,
				log: options.log,
				onTools: () => {
					for (const lease of this.snapshotLeases()) lease.notifyTools();
				},
				onChange: () => {
					for (const lease of this.snapshotLeases()) lease.notifyChange();
				},
			}),
		);
	}

	private snapshotLeases(): SharedStdioLease[] {
		return Array.from(this.leases);
	}

	get activeLeaseCount(): number {
		return this.leases.size;
	}

	get activeHealthyLeaseCount(): number {
		let count = 0;
		for (const lease of this.leases) {
			if (!lease.isStopped) count++;
		}
		return count;
	}

	private activeLease(): SharedStdioLease | undefined {
		for (const lease of this.leases) {
			if (!lease.isStopped) return lease;
		}
		return this.leases.values().next().value;
	}

	private serialize(op: () => Promise<void>): Promise<void> {
		const next = this.opChain.then(op, op);
		this.opChain = next.catch(() => undefined);
		return next;
	}

	reconnectUnderlying(): Promise<void> {
		if (this.closed) return Promise.resolve();
		this.connection.abortOpening();
		return this.serialize(() =>
			this.closed ? Promise.resolve() : detachCallContext(() => this.connection.reconnect()),
		);
	}

	stopUnderlying(): Promise<void> {
		if (this.closed || this.activeHealthyLeaseCount > 0) return Promise.resolve();
		this.connection.abortOpening();
		return this.serialize(() =>
			!this.closed && this.activeHealthyLeaseCount === 0 ? this.connection.stop() : Promise.resolve(),
		);
	}

	ensureUnstopped(): Promise<void> {
		return this.connection.isStopped ? this.reconnectUnderlying() : Promise.resolve();
	}

	acquire(entry: McpServerEntry, callbacks: LeaseCallbacks): McpServerConnection {
		const lease = new SharedStdioLease(this, entry, callbacks);
		this.leases.add(lease);
		lease.notifyLaunch(this.lastLaunched);
		return lease as unknown as McpServerConnection;
	}

	release(lease: SharedStdioLease): Promise<void> {
		this.leases.delete(lease);
		if (this.closed) return Promise.resolve();
		if (this.leases.size > 0) {
			return this.activeHealthyLeaseCount === 0 && !this.connection.isStopped
				? this.stopUnderlying()
				: Promise.resolve();
		}
		this.closed = true;
		evictHub(this);
		const closing = this.connection.close();
		return this.serialize(() => closing);
	}
}

function evictHub(hub: SharedStdioHub): void {
	const name = hub.key.entry.name;
	const bucket = hubsByName.get(name);
	if (!bucket) return;
	const idx = bucket.indexOf(hub);
	if (idx !== -1) bucket.splice(idx, 1);
	if (bucket.length === 0) hubsByName.delete(name);
}

/**
 * Acquire a per-session lease on a shared stdio hub matching all launch-shaping inputs, creating the
 * underlying hub on first use.
 */
export function acquireSharedStdio(options: AcquireSharedStdioOptions): McpServerConnection {
	const { state, server, preparedLaunch } = options;
	const key: SharedStdioKey = {
		entry: structuredClone(server.entry),
		preparedLaunch: structuredClone(preparedLaunch),
		cwd: state.sessionCwd,
		trusted: state.projectTrusted,
		credentials: state.options.credentials,
		createTransport: state.options.createTransport,
		logPath: state.options.logPath,
	};
	const bucket = hubsByName.get(server.entry.name) ?? [];
	let hub = bucket.find((candidate) => !candidate.closed && sameKey(candidate.key, key));
	if (!hub) {
		hub = new SharedStdioHub(key, options);
		bucket.push(hub);
		hubsByName.set(server.entry.name, bucket);
	}
	return hub.acquire(server.entry, {
		prepareLaunch: options.prepareLaunch,
		onLaunch: options.onLaunch,
		onTools: options.onTools,
		onChange: options.onChange,
	});
}

/** Test seam: number of active shared stdio hubs in this process. */
export function sharedStdioHubCount(): number {
	let count = 0;
	for (const bucket of hubsByName.values()) count += bucket.length;
	return count;
}
