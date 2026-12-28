/**
 * The application stream the bridge forwards (`crates/octocode-tui/WIRE.md` §3, §4.1): one connection on the bound
 * session, opened with the terminal's origin, a snapshot first, then every frame verbatim. An application `resync` is
 * forwarded and the connection reopens from a snapshot: the client, like `ApplicationStream`, forgets its cursor on a
 * resync and accepts nothing but a snapshot after it (a `resumed` would only ask for another resync).
 */

import type { ApplicationConnection, ApplicationFrame, TerminalHostNextSteps } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { AgentSession } from "../../core/agent-session.ts";
import { getApplicationPort } from "../../core/application/index.ts";
import { isFatalHostError } from "../../core/boundary-recovery.ts";
import { draftNextSteps } from "../../core/runtime-agent/draft-next-steps.ts";
import { renderFrameMessages } from "./message-render.ts";
import { TerminalNextSteps } from "./next-steps.ts";
import { TransportClosedError } from "./transport.ts";

interface StreamPorts {
	/** Writes one frame to the client and resolves once the client has room for the next; throws once it has gone. */
	write(frame: ApplicationFrame): Promise<void>;
	offer?(frame: TerminalHostNextSteps): void;
	session(): AgentSession;
	/** Nothing more reaches the client. */
	closed(): boolean;
	run(work: () => Promise<void>): void;
	fault?(error: unknown): void;
	/** The connection reopened after the stream's own resync: what the client takes after a snapshot goes out again. */
	resynced(): void;
}

export class ClientStream {
	readonly nextSteps: TerminalNextSteps;
	private connection: ApplicationConnection | undefined;
	private generation = 0;
	private readonly ports: StreamPorts;
	private readonly reportedRendererErrors = new Set<string>();

	constructor(ports: StreamPorts) {
		this.ports = ports;
		this.nextSteps = new TerminalNextSteps(
			ports.offer
				? {
						run: (work) => ports.run(work),
						closed: () => ports.closed(),
						offer: ports.offer,
						draft: draftNextSteps,
					}
				: undefined,
		);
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
					try {
						await this.ports.write(
							renderFrameMessages(
								frame,
								(type) => session.featureHost.getMessageRenderer(type),
								(customType, error) => {
									if (this.reportedRendererErrors.has(customType)) return;
									this.reportedRendererErrors.add(customType);
									this.ports.fault?.(
										new Error(`Custom message renderer "${customType}" failed: ${errorMessage(error)}`),
									);
								},
							),
						);
						if (generation !== this.generation || this.ports.closed()) break;
						const offer = this.nextSteps.forwarded(frame);
						if (offer) this.ports.offer?.(offer);
					} catch (error) {
						this.nextSteps.clear();
						if (error instanceof TransportClosedError || this.ports.closed() || isFatalHostError(error)) throw error;
						if (!this.ports.fault) throw error;
						this.ports.fault(error);
						continue;
					}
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

	close(): void {
		this.nextSteps.clear();
		this.generation++;
		this.connection?.close();
		this.connection = undefined;
	}
}
