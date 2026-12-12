/**
 * A scripted peer standing in for the Rust client, for the bridge tests: a small Node program whose fd 3 is the channel
 * the host adopts (the way the launcher's child adopts its fd 3). It relays every host frame from that channel to the
 * test over a second private pipe (fd 4), and every line the test sends back, so the test speaks the real protocol over the real
 * transport. `{"__exit": n}` makes it exit with code `n`;
 * `{"__closeChannel": true}` closes fd 3 and keeps it running; `{"__together": [frames]}` writes those frames in one write, so the host reads them in one chunk.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Duplex } from "node:stream";
import { type AdoptClientOptions, adoptClient, type TerminalClient } from "../src/modes/rust-tui/transport.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseTerminalHostFrame,
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	TERMINAL_CLIENT_NAME,
	type TerminalClientFrame,
	type TerminalHello,
	type TerminalHostFrame,
	TerminalResponseDataSchemas,
	type TerminalRequestType,
} from "@octocodeai/octocode-contracts";
import { Value } from "typebox/value";

const PEER = `#!${process.execPath}
import net from "node:net";
const at = process.argv.indexOf("--ipc-fd");
const host = new net.Socket({ fd: Number(process.argv[at + 1]), readable: true, writable: true });
const relay = new net.Socket({ fd: 4, readable: true, writable: true });
relay.write(JSON.stringify({ __argv: process.argv.slice(2) }) + "\\n");
let detached = false;
host.on("data", (chunk) => relay.write(chunk));
host.on("end", () => {
	if (!detached) relay.end();
});
host.on("error", () => process.exit(1));
let buffer = "";
relay.setEncoding("utf8");
relay.on("data", (chunk) => {
	buffer += chunk;
	let newline;
	while ((newline = buffer.indexOf("\\n")) !== -1) {
		const line = buffer.slice(0, newline);
		buffer = buffer.slice(newline + 1);
		const message = JSON.parse(line);
		if ("__exit" in message) host.end(() => process.exit(message.__exit));
		else if ("__ignoreTerm" in message) {
			// Stuck: no signal handler runs and a closed channel changes nothing.
			detached = true;
			process.on("SIGTERM", () => {});
		}
		else if ("__ignoreInt" in message) process.on("SIGINT", () => {});
		else if ("__closeChannel" in message) {
			detached = true;
			host.end();
			// Still running, as a client that closed its channel and goes on restoring the terminal.
			setInterval(() => {}, 1000);
		} else if ("__kill" in message) process.kill(process.pid, message.__kill);
		else if ("__together" in message) host.write(message.__together.map((frame) => JSON.stringify(frame) + "\\n").join(""));
		else host.write(line + "\\n");
	}
});
relay.on("close", () => process.exit(0));
`;

type HostQueueFrame = Extract<TerminalHostFrame, { type: "host.queue" }>;
/**
 * A `host.queue` frame split the way the queue was once published: the session's texts by kind (`steering`,
 * `followUp`) and the bridge's own lines (`held`, ids `held-N`), beside the frame's `items`.
 */
export function queueShape(frame: HostQueueFrame | undefined) {
	if (!frame) return undefined;
	const own = (item: HostQueueFrame["items"][number]) => item.id.startsWith("held-");
	const texts = (mode: string) =>
		frame.items.filter((item) => !own(item) && item.mode === mode).map(({ text }) => text);
	return {
		...frame,
		steering: texts("steer"),
		followUp: texts("followUp"),
		held: frame.items.filter(own).map(({ text, mode, carried }) => ({ text, mode, carried })),
	};
}
export const lastQueue = (client: { frames: TerminalHostFrame[] }) =>
	queueShape(client.frames.filter((frame): frame is HostQueueFrame => frame.type === "host.queue").at(-1));

export const helloFrame = (overrides: Partial<TerminalHello> = {}): TerminalHello => ({
	type: "hello",
	protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION,
	client: TERMINAL_CLIENT_NAME,
	terminal: { appearance: "dark" },
	...overrides,
});

type Waiter = { accepts: (frame: TerminalHostFrame) => boolean; resolve: (frame: TerminalHostFrame) => void };

/** The test's side of the peer: every host frame it got (each checked against the contract) and a way to answer. */
export class PeerClient {
	readonly frames: TerminalHostFrame[] = [];
	/** When each frame in `frames` reached the test (`performance.now()`, ms). */
	readonly arrivals: number[] = [];
	/** Host frames the contract refuses, and responses whose data does not fit their request. */
	readonly invalid: unknown[] = [];
	argv: string[] = [];
	private readonly waiters = new Set<Waiter>();
	private readonly requests = new Map<string, TerminalRequestType>();
	private socket: Duplex | undefined;
	private next = 0;
	private readonly taken = new Set<string>();

	attach(socket: Duplex): void {
		this.socket = socket;
		// A peer that ended first closes its relay: a control line to it has no one to reach.
		socket.on("error", () => {});
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (line.trim()) this.accept(JSON.parse(line) as unknown);
				newline = buffer.indexOf("\n");
			}
		});
	}

	private accept(value: unknown): void {
		const record = value as { __argv?: string[] };
		if (record.__argv) {
			this.argv = record.__argv;
			return;
		}
		const frame = parseTerminalHostFrame(value);
		if (!frame) {
			this.invalid.push(value);
			return;
		}
		if (frame.type === "response" && frame.ok) {
			const type = this.requests.get(frame.id);
			if (type && !Value.Check(TerminalResponseDataSchemas[type], frame.data)) this.invalid.push(frame);
		}
		this.frames.push(frame);
		this.arrivals.push(performance.now());
		for (const waiter of this.waiters)
			if (waiter.accepts(frame)) {
				this.waiters.delete(waiter);
				waiter.resolve(frame);
			}
	}

	send(frame: TerminalClientFrame): void {
		if ("id" in frame && frame.type in TerminalResponseDataSchemas)
			this.requests.set(frame.id, frame.type as TerminalRequestType);
		this.socket?.write(`${JSON.stringify(frame)}\n`);
	}

	/** Sends a request with a fresh id and resolves with its response. */
	async request<T extends TerminalRequestType>(
		frame: Omit<Extract<TerminalClientFrame, { type: T }>, "id"> & { type: T },
	): Promise<Extract<TerminalHostFrame, { type: "response" }>> {
		const id = `tui-${++this.next}`;
		const response = this.wait((candidate) => candidate.type === "response" && candidate.id === id);
		this.send({ ...frame, id } as TerminalClientFrame);
		return (await response) as Extract<TerminalHostFrame, { type: "response" }>;
	}

	/** The first frame from now on (or already received after `since`) that `match` accepts. */
	wait(match: (frame: TerminalHostFrame) => boolean, since = this.frames.length, timeoutMs = 20_000) {
		const seen = this.frames.slice(since).find(match);
		if (seen) return Promise.resolve(seen);
		return new Promise<TerminalHostFrame>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiters.delete(waiter);
				reject(
					new Error(`No matching host frame within ${timeoutMs} ms; got ${this.frames.map((f) => f.type).join(", ")}`),
				);
			}, timeoutMs);
			const waiter: Waiter = {
				accepts: match,
				resolve: (frame) => {
					clearTimeout(timer);
					resolve(frame);
				},
			};
			this.waiters.add(waiter);
		});
	}

	/** The `ui.request` of `method` sent from now on (or since `since`). */
	/** The first `ui.request` of `method` not returned before, received already or still to come. */
	async uiRequest(method: string) {
		const frame = await this.wait(
			(candidate) =>
				candidate.type === "ui.request" && candidate.request.method === method && !this.taken.has(candidate.request.id),
			0,
		);
		const { request } = frame as Extract<TerminalHostFrame, { type: "ui.request" }>;
		this.taken.add(request.id);
		return request;
	}

	exit(code: number): void {
		this.control({ __exit: code });
	}

	/** The peer ignores SIGTERM from now on, as a client stuck before its handlers are installed. */
	ignoreTerm(): void {
		this.control({ __ignoreTerm: true });
	}

	/** The peer survives SIGINT from now on, as a client that runs an editor on the terminal. */
	ignoreInterrupt(): void {
		this.control({ __ignoreInt: true });
	}

	/** The peer closes fd 3 and keeps running. */
	closeChannel(): void {
		this.control({ __closeChannel: true });
	}

	/** The peer dies by `signal`, restoring nothing. */
	die(signal: NodeJS.Signals): void {
		this.control({ __kill: signal });
	}

	private control(message: object): void {
		// The peer may have exited already (a finished test's cleanup).
		if (this.socket?.writable) this.socket.write(`${JSON.stringify(message)}\n`);
	}
}

/**
 * A peer process and the pipe it reports to. `client` is the host's end of the peer's fd 3 (created on first use);
 * `connected` resolves with the test's side once the peer is up.
 */
export function createPeer(options: AdoptClientOptions = {}): {
	client: TerminalClient;
	connected: Promise<PeerClient>;
	close(): void;
} {
	const dir = mkdtempSync(join(tmpdir(), "rust-tui-bridge-"));
	const binary = join(dir, "peer.mjs");
	writeFileSync(binary, PEER);
	chmodSync(binary, 0o755);
	const peer = new PeerClient();
	// Keep the test relay independent of Unix socket path limits and filesystem listeners.
	const connected = Promise.withResolvers<PeerClient>();
	let child: ChildProcess | undefined;
	let client: TerminalClient | undefined;
	return {
		get client() {
			if (!client) {
				child = spawn(binary, ["--ipc-fd", "3"], { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"] });
				const relay = child.stdio[4] as Duplex;
				peer.attach(relay);
				relay.once("data", () => connected.resolve(peer));
				relay.once("close", () => connected.reject(new Error("Peer exited before its greeting")));
				child.once("error", connected.reject);
				client = adoptClient({ ...options, channel: child.stdio[3] as Duplex });
			}
			return client;
		},
		connected: connected.promise,
		close: () => {
			child?.kill("SIGKILL");
			child?.stdio[4]?.destroy();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
