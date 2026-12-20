/**
 * The one channel between the bridge and the Rust terminal client (`crates/octocode-tui/WIRE.md` §1): the client is
 * spawned with the terminal on its stdio and a socketpair end as fd 3, and NDJSON frames travel both ways over it. There
 * is no listening socket and no path, so no other process can attach; the client marks fd 3 close-on-exec so its own
 * children never inherit it. The first frame must be `hello` within the deadline, at this protocol version.
 */

import { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
	type ApplicationFrame,
	describeTerminalClientFrameError,
	parseTerminalClientFrame,
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	type TerminalClientFrame,
	type TerminalHello,
	type TerminalHostFrame,
} from "@octocodeai/octocode-contracts";
import { hostChannelFd } from "./host-channel.ts";
import { FrameQueue } from "./frame-queue.ts";
import { readClient } from "./read-client.ts";
import { encodeApplicationFrame, isEncodedApplicationFrame } from "../../core/application/service/frames.ts";

const preEncodedHostFrames = new WeakMap<TerminalHostFrame, string>();

export function attachEncodedHostFrame<T extends TerminalHostFrame>(frame: T, json: string): T {
	preEncodedHostFrames.set(frame, json);
	return frame;
}

export function encodedHostFrame(frame: TerminalHostFrame): string | undefined {
	return preEncodedHostFrames.get(frame);
}

/**
 * The NDJSON line of `frame`. An application or host frame this process created and encoded once is sent as that JSON,
 * not serialized again.
 */
export function frameLine(frame: TerminalHostFrame): string {
	const preEncoded = preEncodedHostFrames.get(frame);
	if (preEncoded !== undefined) return `${preEncoded}\n`;
	const application = frame as ApplicationFrame;
	const json = isEncodedApplicationFrame(application) ? encodeApplicationFrame(application) : JSON.stringify(frame);
	return `${json}\n`;
}

/** Latest-wins slot key for frames whose stale intermediate snapshots can be replaced while socket output drains. */
function replaceableSlot(frame: TerminalHostFrame): string | undefined {
	switch (frame.type) {
		case "host.tick":
		case "host.footer":
		case "host.queue":
		case "host.widgets":
			return frame.type;
		case "ui.request":
			if (frame.request.method === "setWorkingMessage") return "ui.request:setWorkingMessage";
			if (frame.request.method === "setWidget") return `ui.request:setWidget:${frame.request.widgetKey}`;
			return undefined;
		default:
			return undefined;
	}
}

/** How long the client has to send `hello` after it starts. */
const HELLO_DEADLINE_MS = 5000;
/** The longest client line accepted. */
export const MAX_CLIENT_LINE_CHARS = 32 * 1024 * 1024;
/** The fd the client reads frames from (`--ipc-fd 3`). */
const IPC_FD = 3;
/** A peer that stops reading must not retain unlimited responses, notices or pending drain promises. */
const MAX_PENDING_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface AdoptClientOptions {
	/** Defaults to `HELLO_DEADLINE_MS`. */
	helloDeadlineMs?: number;
	/** The inherited channel; defaults to fd 3. */
	fd?: number;
	/** The channel itself, when the caller owns the socket already (tests). */
	channel?: Duplex;
}

let adopted: TerminalClient | undefined;

/** The one client of this process: pre-session questions and the session share it. */
export function hostClient(env: NodeJS.ProcessEnv = process.env): TerminalClient | undefined {
	const fd = hostChannelFd(env);
	if (fd === undefined) return undefined;
	return (adopted ??= adoptClient({ fd }));
}

export interface TerminalClient {
	/**
	 * Writes one frame. Resolves once the frame is below the stream's high-water mark (at once, unless the client is
	 * reading slower than the host writes) or when the client has gone; it never rejects. Throws when the client has
	 * already gone, so a frame is never dropped silently.
	 */
	send(frame: TerminalHostFrame): Promise<void>;
	/**
	 * The client's frames after `hello`, in order; one consumer only. A line that is not a valid frame is answered here
	 * as WIRE.md §6 says (`response{ok:false}` when it has an id, a `notify` request otherwise) and not yielded. Ends
	 * when the channel closes; throws when it fails.
	 */
	frames: AsyncIterable<TerminalClientFrame>;
	/** The client's `hello`. Rejects (and the client is killed) on a deadline, a protocol mismatch or an early exit. */
	hello: Promise<TerminalHello>;
	/** Resolves (with `null`: the client's own exit status belongs to its parent) when the channel closes. */
	exited: Promise<number | null>;
	/** Whether the channel is closed (the client exited, closed fd 3 or was killed): `signal.aborted`. */
	readonly closed: boolean;
	/** Aborts once, when the channel closes: the one lifecycle signal everything the bridge holds follows. */
	readonly signal: AbortSignal;
	/** Closes the channel, which ends the client; safe to call more than once. */
	kill(signal?: NodeJS.Signals): void;
	/**
	 * Stops the one consumer of `frames` (a pending read ends) and lets another start; frames that arrive between are
	 * kept for it. Pre-session questions and the session read the same channel one after the other.
	 */
	releaseFrames(): void;
}

/** `send` after the client has gone. */
export class TransportClosedError extends Error {
	constructor() {
		super("The terminal client has exited");
		this.name = "TransportClosedError";
	}
}

/** A channel error the client's exit explains: it closed its end while the host was writing. */
const isPeerGone = (error: Error): boolean => {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "EPIPE" || code === "ECONNRESET";
};

/**
 * Adopts the host channel the launcher passed (`OCTOCODE_TERMINAL_HOST_FD`, fd 3): the terminal client is this
 * process's parent and owns the terminal; this process is its host. Unix only: Windows has no Rust terminal UI: print
 * mode is the way there.
 */
export function adoptClient(options: AdoptClientOptions = {}): TerminalClient {
	if (process.platform === "win32") throw new Error("The Rust terminal client needs a Unix system");
	const channel: Duplex = options.channel ?? new Socket({ fd: options.fd ?? IPC_FD, readable: true, writable: true });
	let readMore = () => {};
	const queue = new FrameQueue(() => readMore());
	const closing = new AbortController();
	let greeted = false;
	let helloSettle: { resolve(hello: TerminalHello): void; reject(error: Error): void } | undefined;
	const hello = new Promise<TerminalHello>((resolve, reject) => {
		helloSettle = { resolve, reject };
	});
	// Every handshake failure still rejects `hello` for whoever awaits it: nothing is swallowed. This only marks the
	// rejection handled for a caller that awaits `exited` alone, whatever the failure (deadline, protocol, early exit).
	hello.catch(() => {});
	let exitResolve: (code: number | null) => void = () => {};
	const exited = new Promise<number | null>((resolve) => {
		exitResolve = resolve;
	});
	let draining: { promise: Promise<void>; finish(): void } | undefined;
	const pending: Array<{ slot?: string; line: string; bytes: number }> = [];
	let pendingBytes = 0;

	const failHello = (error: Error) => {
		const settle = helloSettle;
		helloSettle = undefined;
		clearTimeout(deadline);
		if (!settle) return;
		settle.reject(error);
		kill();
	};

	const close = (error?: Error) => {
		if (closing.signal.aborted) return;
		closing.abort();
		clearTimeout(deadline);
		pending.length = 0;
		pendingBytes = 0;
		draining?.finish();
		if (!channel.destroyed) channel.destroy();
		queue.end(error);
		exitResolve(null);
		failHello(error ?? new Error("The terminal client closed its channel before hello"));
	};

	const kill = () => close();

	const deadlineMs = options.helloDeadlineMs ?? HELLO_DEADLINE_MS;
	const deadline = setTimeout(
		() => failHello(new Error(`The terminal client sent no hello within ${deadlineMs} ms`)),
		deadlineMs,
	);

	const startDrain = (): Promise<void> => {
		if (draining) return draining.promise;
		const deferred = Promise.withResolvers<void>();
		const onDrain = () => {
			channel.off("drain", onDrain);
			while (pending.length > 0 && !closing.signal.aborted && !channel.destroyed) {
				const next = pending.shift()!;
				pendingBytes -= next.bytes;
				if (!channel.write(next.line)) {
					channel.once("drain", onDrain);
					return;
				}
			}
			draining = undefined;
			deferred.resolve();
		};
		const finish = () => {
			channel.off("drain", onDrain);
			draining = undefined;
			deferred.resolve();
		};
		draining = { promise: deferred.promise, finish };
		channel.once("drain", onDrain);
		return deferred.promise;
	};

	const write = (frame: TerminalHostFrame): Promise<void> => {
		if (closing.signal.aborted || channel.destroyed) throw new TransportClosedError();
		const line = frameLine(frame);
		const bytes = Buffer.byteLength(line);
		if (draining) {
			const slot = replaceableSlot(frame);
			const existing = slot !== undefined ? pending.findIndex((entry) => entry.slot === slot) : -1;
			const nextPendingBytes = existing >= 0 ? pendingBytes - pending[existing].bytes + bytes : pendingBytes + bytes;
			if (channel.writableLength + nextPendingBytes > MAX_PENDING_OUTPUT_BYTES) {
				close(new Error("The terminal client stopped reading; its output queue is full"));
				throw new TransportClosedError();
			}
			pendingBytes = nextPendingBytes;
			if (existing >= 0) pending[existing] = { slot, line, bytes };
			else pending.push({ slot, line, bytes });
			return draining.promise;
		}
		if (channel.writableLength + bytes > MAX_PENDING_OUTPUT_BYTES) {
			close(new Error("The terminal client stopped reading; its output queue is full"));
			throw new TransportClosedError();
		}
		if (channel.write(line)) return Promise.resolve();
		return startDrain();
	};

	/** WIRE.md §6: a frame with an id always gets a response; one without is reported as an error notice. */
	const refuse = (value: unknown, error: string) => {
		const id =
			typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string"
				? (value as { id: string }).id
				: undefined;
		if (closing.signal.aborted) return;
		try {
			// `write` never rejects; it throws when the channel is already gone.
			void write(
				id !== undefined
					? { type: "response", id, ok: false, error }
					: {
							type: "ui.request",
							request: {
								type: "extension_ui_request",
								id: `bridge-${++refused}`,
								method: "notify",
								message: `The terminal client sent a frame the host cannot read: ${error}`,
								notifyType: "error",
							},
						},
			);
		} catch (failure) {
			// The channel can be destroyed before its close is seen here (`closed`): nobody is left to answer.
			if (!(failure instanceof TransportClosedError)) throw failure;
		}
	};
	let refused = 0;

	const accept = (line: string) => {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			// Before the handshake nothing but `hello` is read, and nothing is answered.
			if (!greeted) failHello(new Error("The terminal client's first line is not JSON"));
			else refuse(undefined, "the line is not JSON");
			return;
		}
		if (!greeted) {
			const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
			if (record.type !== "hello") {
				failHello(new Error(`The terminal client's first frame is ${String(record.type)}, not hello`));
				return;
			}
			if (record.protocol !== TERMINAL_BRIDGE_PROTOCOL_VERSION) {
				failHello(
					new Error(
						`The terminal client speaks protocol ${String(record.protocol)}; this host speaks ${TERMINAL_BRIDGE_PROTOCOL_VERSION}`,
					),
				);
				return;
			}
			const frame = parseTerminalClientFrame(value);
			if (!frame || frame.type !== "hello") {
				failHello(new Error(`Invalid hello: ${describeTerminalClientFrameError(value) ?? "unknown shape"}`));
				return;
			}
			greeted = true;
			clearTimeout(deadline);
			const settle = helloSettle;
			helloSettle = undefined;
			settle?.resolve(frame);
			return;
		}
		const frame = parseTerminalClientFrame(value);
		if (frame) queue.push(frame, line.length);
		else refuse(value, describeTerminalClientFrameError(value) ?? "invalid frame");
	};

	readMore = readClient(
		channel,
		{ closed: () => closing.signal.aborted, full: () => queue.full, accept, close },
		MAX_CLIENT_LINE_CHARS,
	);
	channel.on("error", (error: Error) => close(isPeerGone(error) ? undefined : error));

	return {
		send: write,
		frames: queue,
		hello,
		exited,
		get closed() {
			return closing.signal.aborted;
		},
		signal: closing.signal,
		kill,
		releaseFrames: () => queue.release(),
	};
}
