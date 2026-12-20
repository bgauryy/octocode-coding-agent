import { randomBytes } from "node:crypto";
import { sameSecret } from "@octocodeai/octocode-common/env";
import net, { type AddressInfo } from "node:net";
import { Value } from "typebox/value";
import {
	ATTACH_MAX_EVENT_BYTES,
	ATTACH_MAX_REQUEST_BYTES,
	ATTACH_MAX_RESPONSE_BYTES,
	ATTACH_PROTOCOL_VERSION,
	AttachRequestSchema,
	type AttachEvent,
	type AttachRecord,
	type AttachResponse,
} from "@octocodeai/octocode-contracts/daemon";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { processStartTime } from "../shared/process.ts";
import { LineReader } from "@octocodeai/octocode-common/line-splitter";
import {
	answerAttachRequest,
	attachCapabilities,
	attachFailure,
	type AttachPeer,
	type AttachSource,
} from "./attach-server-dispatch.ts";
import type { FeatureContext } from "../../core/features/index.ts";
import { attachRecordPath, webDaemonPaths } from "./paths.ts";
import { removeRecord, sweepAttachRecords, writeAttachRecord } from "./records.ts";

export type { AttachSource } from "./attach-server-dispatch.ts";

export interface SessionAttach {
	/** Starts this session's attach endpoint when it is not running; undefined for a subagent or a host without a workspace. */
	ensure(ctx: FeatureContext): Promise<AttachEndpoint | undefined>;
}

/** A peer that has not said hello by now is dropped: unauthenticated sockets are cheap for a stranger to open. */
const HELLO_TIMEOUT_MS = 2000;
/** Authenticated daemon connections. Unauthenticated sockets do not count against it. */
const MAX_CONNECTIONS = 8;
/** Sockets waiting for their hello; when full the oldest is dropped, so a stranger cannot keep the daemon out. */
const MAX_PENDING = 16;

export interface AttachEndpoint {
	readonly sessionId: string;
	readonly port: number;
	close(): Promise<void>;
}

/**
 * The session's owner-only attach endpoint: loopback TCP, newline-delimited JSON, one capability per session run
 * (32 random bytes in `attach/<sessionId>.json`, mode 0600). The first request on a connection must be `attach.hello`
 * with that token; anything else closes it. The endpoint adds no authority: it calls the same application port and
 * workspace connection the in-process server uses, so permissions and execution stay in this process.
 */
export async function startAttachServer(
	source: AttachSource,
	env: NodeJS.ProcessEnv = process.env,
): Promise<AttachEndpoint> {
	const token = randomBytes(32).toString("hex");
	interface Entry {
		socket: net.Socket;
		peer: AttachPeer;
	}
	const peers = new Set<Entry>();
	const pending = new Set<Entry>();
	const server = net.createServer((socket) => {
		// Nothing a peer sends may throw out of a socket handler: a failure ends that socket only.
		socket.on("error", () => socket.destroy());
		socket.setNoDelay(true);
		socket.unref();
		let authenticated = false;
		const send = (message: AttachResponse | AttachEvent): boolean => {
			if (socket.destroyed) return true;
			const line = `${JSON.stringify(message)}\n`;
			if ("event" in message && Buffer.byteLength(line) > ATTACH_MAX_EVENT_BYTES) return false;
			if (socket.writableLength > ATTACH_MAX_RESPONSE_BYTES) socket.destroy();
			else socket.write(line);
			return true;
		};
		const peer: AttachPeer = { streams: new Map(), send };
		const entry: Entry = { socket, peer };
		if (pending.size >= MAX_PENDING) {
			const oldest = pending.values().next().value;
			if (oldest) {
				pending.delete(oldest);
				oldest.socket.destroy();
			}
		}
		pending.add(entry);
		const timeout = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
		timeout.unref();
		const refuse = (id: string, code: string, message: string) => {
			send(attachFailure(id, code, message));
			socket.end();
		};
		const handle = (line: string) => {
			let raw: unknown;
			try {
				raw = JSON.parse(line);
			} catch {
				return socket.destroy();
			}
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return socket.destroy();
			const message = raw as { id?: unknown; method?: unknown; params?: unknown };
			const id = typeof message.id === "string" ? message.id : "";
			if (!authenticated) {
				const params =
					typeof message.params === "object" && message.params !== null
						? (message.params as Record<string, unknown>)
						: {};
				if (message.method !== "attach.hello" || typeof params.token !== "string")
					return refuse(id, "unauthorized", "Say attach.hello first.");
				if (!sameSecret(token, params.token)) return refuse(id, "unauthorized", "Wrong attach token.");
				if (params.protocolVersion !== ATTACH_PROTOCOL_VERSION)
					return refuse(id, "protocol", "Unsupported attach protocol; restart this session to connect.");
				if (peers.size >= MAX_CONNECTIONS) return refuse(id, "busy", "Too many daemon connections.");
				authenticated = true;
				clearTimeout(timeout);
				pending.delete(entry);
				peers.add(entry);
				send({
					id,
					ok: true,
					result: {
						sessionId: source.sessionId,
						protocolVersion: ATTACH_PROTOCOL_VERSION,
						capabilities: attachCapabilities(source),
					},
				});
				return;
			}
			if (!Value.Check(AttachRequestSchema, raw))
				return void send(attachFailure(id, "invalid", "Invalid attach request."));
			const request = raw;
			void answerAttachRequest(source, peer, request).then(
				(result) => send({ id: request.id, ok: true, ...(result === undefined ? {} : { result }) }),
				(error: unknown) => send(attachFailure(request.id, "failed", errorMessage(error))),
			);
		};
		const reader = new LineReader(
			ATTACH_MAX_REQUEST_BYTES,
			(line) => {
				try {
					handle(line);
				} catch {
					socket.destroy();
				}
			},
			() => socket.destroy(),
		);
		socket.on("data", (chunk) => {
			try {
				reader.push(chunk);
			} catch {
				socket.destroy();
			}
		});
		socket.on("close", () => {
			clearTimeout(timeout);
			peers.delete(entry);
			pending.delete(entry);
			peer.unsubscribe?.();
			peer.unsubscribeProfiler?.();
			peer.unsubscribeWatch?.();
			for (const connection of peer.streams.values()) connection.close();
			peer.streams.clear();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	server.unref();
	const port = (server.address() as AddressInfo).port;
	// Records of sessions killed without their shutdown never go away on their own.
	await sweepAttachRecords(webDaemonPaths(env).attachDir);
	const file = attachRecordPath(env, source.sessionId);
	const record: AttachRecord = {
		protocolVersion: ATTACH_PROTOCOL_VERSION,
		sessionId: source.sessionId,
		pid: process.pid,
		...(processStartTime(process.pid) ? { pid_started: processStartTime(process.pid) } : {}),
		port,
		token,
		cwd: source.cwd,
		repo: source.repo,
		startedAt: Date.now(),
	};
	try {
		writeAttachRecord(file, record);
	} catch (error) {
		server.close();
		throw error;
	}
	let closing: Promise<void> | undefined;
	return {
		sessionId: source.sessionId,
		port,
		close: () =>
			(closing ??= new Promise<void>((resolve) => {
				removeRecord(file, (text) => text.includes(token));
				for (const { socket, peer } of [...peers, ...pending]) {
					peer.send({ event: "session.closed" });
					socket.end();
				}
				server.close(() => resolve());
				// Give the farewell line a moment to flush, then drop whatever is left.
				setTimeout(() => {
					for (const { socket } of [...peers, ...pending]) socket.destroy();
				}, 200).unref();
			})),
	};
}
