/**
 * The application stream the bridge forwards (`crates/octocode-tui/WIRE.md` §3, §4.1): one connection on the bound
 * session, opened with the terminal's origin, a snapshot first, then every frame verbatim. An application `resync` is
 * forwarded and the connection reopens from a snapshot: the client, like `ApplicationStream`, forgets its cursor on a
 * resync and accepts nothing but a snapshot after it (a `resumed` would only ask for another resync).
 */

import type { ApplicationConnection, ApplicationFrame } from "@octocodeai/octocode-contracts";
import type { AgentSession } from "../../core/agent-session.ts";
import { getApplicationPort } from "../../core/application/index.ts";
import { carriesRendered, renderFrameMessages } from "./message-render.ts";

interface StreamPorts {
	/** Writes one frame to the client and resolves once the client has room for the next; throws once it has gone. */
	write(frame: ApplicationFrame): Promise<void>;
	session(): AgentSession;
	/** Columns of the client's terminal, the width custom messages are drawn for. */
	width(): number;
	/** Nothing more reaches the client. */
	closed(): boolean;
	run(work: () => Promise<void>): void;
	/** The connection reopened after the stream's own resync: what the client takes after a snapshot goes out again. */
	resynced(): void;
}

export class ClientStream {
	private connection: ApplicationConnection | undefined;
	private generation = 0;
	/** A frame sent carried rows a renderer drew: they are redrawn when the width or the theme changes. */
	private drew = false;
	private readonly ports: StreamPorts;

	constructor(ports: StreamPorts) {
		this.ports = ports;
	}

	/** The open connection; absent only while a rebind swaps it. */
	get current(): ApplicationConnection | undefined {
		return this.connection;
	}

	/** Opens the connection and forwards its frames; resolves once the first went out (or the stream ended). */
	connect(): Promise<void> {
		this.close();
		if (this.ports.closed()) return Promise.resolve();
		const generation = this.generation;
		const opened = Promise.withResolvers<void>();
		const session = this.ports.session();
		const connection = getApplicationPort(session).connect({ sessionId: session.sessionId, origin: "terminal" });
		this.connection = connection;
		this.ports.run(async () => {
			try {
				for await (const frame of connection) {
					if (generation !== this.generation || this.ports.closed()) break;
					const out = renderFrameMessages(
						frame,
						(type) => session.featureHost.getMessageRenderer(type),
						this.ports.width(),
					);
					if (carriesRendered(out)) this.drew = true;
					await this.ports.write(out);
					opened.resolve();
					if (frame.type === "resync") {
						if (generation === this.generation) this.resync();
						break;
					}
				}
			} finally {
				opened.resolve();
			}
		});
		return opened.promise;
	}

	/** The stream said the client's cursor is no good: reopen from a snapshot. */
	private resync(): void {
		this.ports.run(async () => {
			await this.connect();
			this.ports.resynced();
		});
	}

	/**
	 * The client's width or theme changed: its custom messages are drawn again by sending a snapshot, which replaces its
	 * cells. Nothing goes out when no message has been drawn by a renderer.
	 */
	redraw(): Promise<void> {
		return this.drew ? this.connect() : Promise.resolve();
	}

	close(): void {
		this.generation++;
		this.connection?.close();
		this.connection = undefined;
	}
}
