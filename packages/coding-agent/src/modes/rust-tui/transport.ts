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
import { encodeApplicationFrame, isEncodedApplicationFrame } from "../../core/application/service/frames.ts";

/**
 * The NDJSON line of `frame`. An application frame this process created and encoded once is sent as that JSON, not
 * serialized again.
 */
export function frameLine(frame: TerminalHostFrame): string {
	const application = frame as ApplicationFrame;
	const json = isEncodedApplicationFrame(application) ? encodeApplicationFrame(application) : JSON.stringify(frame);
	return `${json}\n`;
}

/** How long the client has to send `hello` after it starts. */
const HELLO_DEADLINE_MS = 5000;
/** The longest client line accepted. */
export const MAX_CLIENT_LINE_CHARS = 32 * 1024 * 1024;
/** The fd the client reads frames from (`--ipc-fd 3`). */
const IPC_FD = 3;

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

/** One-consumer async queue of frames that ends, or fails, once. */
class FrameQueue implements AsyncIterable<TerminalClientFrame> {
	private readonly items: TerminalClientFrame[] = [];
	private waiter:
		| { resolve(result: IteratorResult<TerminalClientFrame>): void; reject(error: Error): void }
		| undefined;
	private ended = false;
	private failure: Error | undefined;
	private taken = false;

	push(frame: TerminalClientFrame): void {
		if (this.ended) return;
		if (this.waiter) {
			const waiter = this.waiter;
			this.waiter = undefined;
			waiter.resolve({ value: frame, done: false });
		} else this.items.push(frame);
	}

	end(error?: Error): void {
		if (this.ended) return;
		this.ended = true;
		this.failure = error;
		const waiter = this.waiter;
		this.waiter = undefined;
		if (!waiter) return;
		if (error) waiter.reject(error);
		else waiter.resolve({ value: undefined, done: true });
	}

	/** Ends the consumer's pending read and lets a new consumer start; the queue itself stays open. */
	release(): void {
		this.taken = false;
		const waiter = this.waiter;
		this.waiter = undefined;
		waiter?.resolve({ value: undefined, done: true });
	}

	[Symbol.asyncIterator](): AsyncIterator<TerminalClientFrame> {
		if (this.taken) throw new Error("The terminal client's frames have one consumer");
		this.taken = true;
		return {
			next: () => {
				const item = this.items.shift();
				if (item) return Promise.resolve({ value: item, done: false });
				if (this.ended) {
					if (this.failure) {
						const failure = this.failure;
						this.failure = undefined;
						return Promise.reject(failure);
					}
					return Promise.resolve({ value: undefined, done: true });
				}
				return new Promise((resolve, reject) => {
					this.waiter = { resolve, reject };
				});
			},
			return: () => {
				this.items.length = 0;
				this.end();
				return Promise.resolve({ value: undefined, done: true });
			},
		};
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
	const queue = new FrameQueue();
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
	const drainWaiters = new Set<() => void>();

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
		for (const resolve of drainWaiters) resolve();
		drainWaiters.clear();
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

	const write = (frame: TerminalHostFrame): Promise<void> => {
		if (closing.signal.aborted || channel.destroyed) throw new TransportClosedError();
		if (channel.write(frameLine(frame))) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const done = () => {
				drainWaiters.delete(done);
				channel.off("drain", done);
				resolve();
			};
			drainWaiters.add(done);
			channel.once("drain", done);
		});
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
		if (frame) queue.push(frame);
		else refuse(value, describeTerminalClientFrameError(value) ?? "invalid frame");
	};

	{
		// The open line's pieces, joined once its newline arrives: only each new chunk is searched, so a long line (an
		// image upload) costs one copy instead of one per chunk.
		let pieces: string[] = [];
		let pending = 0;
		const overlong = () => {
			close(new Error(`A terminal client line exceeds ${MAX_CLIENT_LINE_CHARS} characters`));
			kill();
		};
		channel.setEncoding("utf8");
		channel.on("data", (chunk: string) => {
			let start = 0;
			let newline = chunk.indexOf("\n");
			while (newline !== -1 && !closing.signal.aborted) {
				if (pending + newline - start > MAX_CLIENT_LINE_CHARS) {
					overlong();
					return;
				}
				pieces.push(chunk.slice(start, newline));
				const line = pieces.join("").trim();
				pieces = [];
				pending = 0;
				if (line) accept(line);
				start = newline + 1;
				newline = chunk.indexOf("\n", start);
			}
			if (closing.signal.aborted || start === chunk.length) return;
			pieces.push(start === 0 ? chunk : chunk.slice(start));
			pending += chunk.length - start;
			if (pending > MAX_CLIENT_LINE_CHARS) overlong();
		});
		channel.once("end", () => {
			const rest = pieces.join("").trim();
			pieces = [];
			pending = 0;
			if (rest && !closing.signal.aborted) accept(rest);
			close();
		});
		channel.on("error", (error: Error) => close(isPeerGone(error) ? undefined : error));
		channel.once("close", () => close());
	}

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
