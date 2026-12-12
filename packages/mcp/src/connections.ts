/** Connection lifecycle of the configured servers: start, wait, sign in, reconnect, enable and disable. */

import type { McpContext } from "./host/types.ts";
import type { McpServerEntry } from "./config.ts";
import { hasDirectTools } from "./exposure.ts";
import { McpSignInCancelledError, type McpSignInPrompt, signInMcpServer } from "./oauth.ts";
import { saveConfig } from "./persistence.ts";
import { loadMcpRuntime } from "./runtime.lazy.ts";
import type { McpServerConnection } from "./runtime.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { adoptHanded, bindOwner, type ConnectionOwner, type HandedConnection } from "./handover.ts";
import { describeState, isEnabled, type McpServer } from "./server.ts";
import { acquireSharedStdio, isShareableStdio } from "./shared-stdio.ts";
import type { McpFeatureState } from "./state.ts";
import { hideTools, registerTools } from "./tool-registry.ts";

function storedTokens(state: McpFeatureState, connection: McpServerConnection): string {
	const url = connection.oauthUrl;
	const { credentials } = state;
	return url && credentials ? JSON.stringify(credentials.tokens(connection.name, url) ?? null) : "null";
}

function onConnectionChange(state: McpFeatureState, connection: McpServerConnection): void {
	if (connection.state !== "needs-auth") state.tokensAtSignIn.delete(connection);
	else if (!state.tokensAtSignIn.has(connection)) state.tokensAtSignIn.set(connection, storedTokens(state, connection));
	state.emitChange();
}

/** Reconnect servers that need a sign-in when their credentials were stored since. */
export async function reconnectSignedIn(state: McpFeatureState): Promise<void> {
	const signedIn = [...state.tokensAtSignIn].filter(
		([connection, tokens]) => storedTokens(state, connection) !== tokens,
	);
	if (signedIn.length === 0) return;
	for (const [connection] of signedIn) state.tokensAtSignIn.delete(connection);
	await Promise.allSettled(signedIn.map(([connection]) => connection.reconnect()));
}

/** The connected servers re-register with `connection`'s catalog (`McpServerConnection` reports it through `onTools`). */
function catalogChanged(state: McpFeatureState, connection: McpServerConnection): void {
	for (const current of state.connections())
		if (current === connection || current.state === "connected") registerTools(state, current);
}

/**
 * Create the server's connection, loading the MCP runtime on first use. Its callbacks reach the session through an
 * owner, which a later session rebinds when it takes the connection over (`handover.ts`).
 */
async function createConnection(
	state: McpFeatureState,
	server: McpServer,
	isCurrent: () => boolean,
): Promise<McpServerConnection | undefined> {
	const { options } = state;
	const { createServerConnection } = await loadMcpRuntime();
	if (!isCurrent()) return undefined;
	const owner: ConnectionOwner = { state, isCurrent };
	const onLaunch = (launched: McpServerConnection, prepared: McpServerEntry) =>
		owner.state.preparedLaunches.set(launched, prepared);
	const onTools = (connection: McpServerConnection) => {
		if (owner.isCurrent()) catalogChanged(owner.state, connection);
	};
	const onChange = (connection: McpServerConnection) => {
		if (owner.isCurrent()) onConnectionChange(owner.state, connection);
		else owner.state.tokensAtSignIn.delete(connection);
	};
	const providerToken = async (provider: string) => owner.state.modelRegistry?.getApiKeyForProvider(provider);
	let preparedLaunch: McpServerEntry | undefined;
	try {
		preparedLaunch = state.prepareLaunch(server.entry, state.sessionCwd);
	} catch {
		preparedLaunch = undefined;
	}
	const connection =
		preparedLaunch && isShareableStdio(state, server, preparedLaunch)
			? acquireSharedStdio({
					state,
					server,
					preparedLaunch,
					prepareLaunch: (entry, cwd) => owner.state.prepareLaunch(entry, cwd),
					createServerConnection,
					credentials: state.getCredentials(),
					providerToken,
					log: state.getServerLog(),
					onLaunch,
					onTools,
					onChange,
				})
			: createServerConnection({
					entry: server.entry,
					cwd: state.sessionCwd,
					createTransport: options.createTransport,
					prepareLaunch: (entry, cwd) => owner.state.prepareLaunch(entry, cwd),
					onLaunch,
					credentials: state.getCredentials(),
					providerToken,
					log: state.getServerLog(),
					onTools,
					onChange,
				});
	bindOwner(connection, owner);
	server.connection = connection;
	state.emitChange();
	return connection;
}

/**
 * Connect the server in the background. `server.ready` settles when it connected or failed;
 * failures show in its state. It starts after `after`, unless disabled, replaced, or shut down
 * meanwhile. The returned promise rejects when the MCP runtime cannot be loaded.
 */
export function startConnection(
	state: McpFeatureState,
	server: McpServer,
	after?: Promise<unknown>,
	/** False for a start that does not choose the server for the session (a hook's call): it stays `unselected`. */
	chosen = true,
	/** The connection the replaced session handed over for this server: adopted when its launch matches, else closed. */
	handed?: HandedConnection,
): Promise<void> {
	const { signal } = state.session;
	const attempt = Symbol();
	server.attempt = attempt;
	if (chosen) server.unselected = undefined;
	const isCurrent = () =>
		!signal.aborted && server.attempt === attempt && isEnabled(server) && state.servers.includes(server);
	const ready = (async () => {
		try {
			await after;
		} catch (error) {
			if (handed) await handed.connection.close();
			throw error;
		}
		if (handed) {
			const adopted = isCurrent() ? adoptHanded(state, server, handed, isCurrent) : undefined;
			// Not reusable: its server stops before a fresh one launches, as at the end of the replaced session.
			if (!adopted) await handed.connection.close();
			else {
				server.connection = adopted;
				state.emitChange();
				catalogChanged(state, adopted);
				return;
			}
		}
		if (!isCurrent()) return;
		const connection = await createConnection(state, server, isCurrent);
		if (!connection || !isCurrent()) return;
		await connection.getClient().catch(() => undefined);
	})();
	server.ready = ready.catch(() => undefined);
	return ready;
}

/**
 * Wait for the latest connection attempts, including ones queued while waiting, or an abort. Returns the servers whose
 * attempt had not settled when the wait ended.
 */
export async function waitForServers(
	state: McpFeatureState,
	waiting: readonly McpServer[],
	stop: AbortSignal | undefined,
): Promise<McpServer[]> {
	// A session can close while a caller with its own signal waits for discovery.
	const signal = stop ? AbortSignal.any([state.session.signal, stop]) : state.session.signal;
	const settled = new Set<Promise<void>>();
	const stillPending = (attempts: { server: McpServer; ready: Promise<void> }[]) =>
		attempts.flatMap(({ server, ready }) => (settled.has(ready) || !isLive(state, server) ? [] : [server]));
	for (;;) {
		const ready = waiting.flatMap((server) =>
			isLive(state, server) && server.ready ? [{ server, ready: server.ready }] : [],
		);
		if (ready.length === 0 || signal.aborted) return stillPending(ready);
		for (const { ready: attempt } of ready) void attempt.then(() => settled.add(attempt));
		let onAbort: (() => void) | undefined;
		await Promise.race([
			Promise.all(ready.map((attempt) => attempt.ready)),
			new Promise<void>((resolve) => {
				onAbort = () => resolve();
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
		if (onAbort) signal.removeEventListener("abort", onAbort);
		// Done when aborted, or when no attempt was replaced by a newer one while waiting.
		if (
			signal.aborted ||
			ready.every((attempt) => !isLive(state, attempt.server) || attempt.ready === attempt.server.ready)
		)
			return stillPending(ready);
	}
}

function isLive(state: McpFeatureState, server: McpServer): boolean {
	return isEnabled(server) && state.servers.includes(server);
}

/**
 * The first prompt waits for servers whose tools are declared to the model, so they are declared in its first request
 * and every session with the same servers starts from the same cached prefix, but not indefinitely: a slow or hanging
 * server must not hold up the prompt.
 */
export async function waitForDirectServers(state: McpFeatureState, ctx: McpContext): Promise<void> {
	if (state.waitedForStartup) return;
	state.waitedForStartup = true;
	const ready = state.servers.flatMap((server) =>
		isEnabled(server) && hasDirectTools(server.entry) && server.ready ? [server.ready] : [],
	);
	if (ready.length === 0 || ctx.signal?.aborted || state.session.signal.aborted) return;
	const signal = AbortSignal.any([state.session.signal, ...(ctx.signal ? [ctx.signal] : [])]);
	let abort: (() => void) | undefined;
	let timer: NodeJS.Timeout | undefined;
	const finished = await Promise.race([
		Promise.all(ready).then(() => true),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), state.startupWaitMs);
			abort = () => resolve(true);
			signal.addEventListener("abort", abort, { once: true });
		}),
	]);
	clearTimeout(timer);
	if (abort) signal.removeEventListener("abort", abort);
	if (!finished) {
		ctx.ui.notify("MCP servers are still connecting; their tools become available once connected.", "info");
	}
}

/** Sign in, then reconnect. Returns an error message on failure. `cancel` or the session's end stops the sign-in. */
export async function signIn(
	state: McpFeatureState,
	server: McpServer,
	prompt: McpSignInPrompt,
	cancel?: AbortSignal,
): Promise<string | undefined> {
	const connection = server.connection;
	const url = connection?.oauthUrl;
	if (!connection || !url) return `MCP server "${server.entry.name}" does not use OAuth.`;
	const signal = cancel ? AbortSignal.any([state.session.signal, cancel]) : state.session.signal;
	try {
		await state.track(
			signInMcpServer({
				serverUrl: url,
				store: state.getCredentials().forServer(server.entry.name, url),
				settings: connection.oauthSettings(),
				challenge: connection.challenge,
				prompt,
				signal,
			}),
		);
	} catch (error) {
		if (error instanceof McpSignInCancelledError) return "Sign-in cancelled.";
		return `Sign-in failed: ${errorMessage(error)}`;
	}
	// The challenge that asked for this sign-in (for example for more scope) is answered.
	connection.challenge = undefined;
	try {
		await connection.reconnect();
	} catch (error) {
		return `Signed in, but ${errorMessage(error)}`;
	}
	return undefined;
}

export async function signOut(state: McpFeatureState, server: McpServer): Promise<boolean> {
	const connection = server.connection;
	const url = connection?.oauthUrl;
	if (!connection || !url) return false;
	const removed = state.getCredentials().remove(server.entry.name, url);
	await connection.signOut();
	return removed;
}

export async function reconnect(server: McpServer): Promise<string | undefined> {
	const connection = server.connection;
	if (!connection) return `MCP server "${server.entry.name}" is ${describeState(server, false)}.`;
	const previous = server.ready;
	// A hung connect is cancelled rather than waited out; `previous` then settles at once.
	connection.abortOpening();
	const ready = (async () => {
		await previous;
		await connection.reconnect();
	})();
	server.ready = ready.catch(() => undefined);
	try {
		await ready;
		return undefined;
	} catch (error) {
		return errorMessage(error);
	}
}

/** Returns an error message when the config could not be saved; connection errors show in the state. */
export async function setEnabled(
	state: McpFeatureState,
	server: McpServer,
	enabled: boolean,
	inProject = false,
): Promise<string | undefined> {
	const wasEnabled = isEnabled(server);
	const failed = saveConfig(state, server, { enabled }, inProject);
	if (failed) return failed;
	if (enabled && wasEnabled) {
		state.emitChange();
		return undefined;
	}
	if (!enabled) {
		const connection = server.connection;
		server.attempt = undefined;
		server.connection = undefined;
		if (connection) {
			// A reconnect may already have detached its old client while awaiting transport
			// shutdown. Closing the connection alone does not wait for that reconnect.
			server.closing = Promise.all([connection.close(), server.ready]).then(() => undefined);
		}
		const closing = server.closing;
		hideTools(state, server.entry.name);
		state.emitChange();
		try {
			await closing;
		} finally {
			if (server.closing === closing) server.closing = undefined;
		}
		return undefined;
	}
	await startConnection(state, server, server.closing);
	return undefined;
}
