import { AsyncResource } from "node:async_hooks";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import {
	type HostCall,
	type HostCancel,
	type HostChunk,
	type HostChunkPayload,
	type HostPortName,
	type HostReply,
	type HostReplyPayload,
	type HostRequest,
	parseHostChunkPayload,
	parseHostReplyPayload,
	parseHostRuntimeFrame,
} from "@octocodeai/octocode-contracts/host-ports";

/** A frame the host sends back to the runtime. */
export type HostPortFrame = HostChunk | HostReply;
/** Sends one frame to the runtime; false when the channel is closed. */
export type HostPortSend = (frame: HostPortFrame) => boolean;

/** What a handler sees of its call. */
interface HostCallContext<P extends HostPortName = HostPortName> {
	readonly runId: string;
	readonly callId: string;
	/** Aborted when the runtime sends `host_cancel` for this call. */
	readonly signal: AbortSignal;
	/** Streams one delta to the runtime; checked against the port's chunk schema (throws on a mismatch). */
	chunk(payload: HostChunkPayload<P>): boolean;
}

export type HostPortHandler<P extends HostPortName> = (
	payload: HostRequest<P>,
	ctx: HostCallContext<P>,
) => Promise<HostReplyPayload<P>> | HostReplyPayload<P>;

type AnyHandler = (payload: unknown, ctx: HostCallContext) => unknown;

/**
 * The async contexts captured for the runs of one pool. Each pool executor owns a scope, so two executors that produce
 * the same run id never end each other's context.
 */
export class HostRunScope {
	readonly #runs = new Map<string, AsyncResource>();

	/** Captures the caller's async context (every active `AsyncLocalStorage` store) for the calls of `runId`. */
	begin(runId: string): void {
		this.#runs.get(runId)?.emitDestroy();
		this.#runs.set(runId, new AsyncResource("octocode.host-port-run"));
	}

	end(runId: string): void {
		this.#runs.get(runId)?.emitDestroy();
		this.#runs.delete(runId);
	}

	/** Runs `fn` in the context captured for `runId`, or directly when the run has none. */
	run<T>(runId: string, fn: () => T): T {
		const scope = this.#runs.get(runId);
		return scope ? scope.runInAsyncScope(fn) : fn();
	}
}

const hasString = (value: unknown, key: string): string | undefined => {
	const found = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
	return typeof found === "string" && found.length > 0 ? found : undefined;
};

/**
 * The TypeScript side of the host port channel: ports are registered by name and the runtime's `host_call` frames are
 * dispatched to them. A call for a run executes in the async context captured when that run began (`beginRun`), so
 * code that reads an `AsyncLocalStorage` set up around the run sees the same values on the host side.
 */
const NEVER_ABORTED = new AbortController().signal;

export class HostPortRegistry {
	readonly #handlers = new Map<string, AnyHandler>();
	readonly #repliesAfterCancel = new Set<string>();
	readonly #defaultRuns = new HostRunScope();
	readonly #calls = new Map<string, AbortController>();

	/**
	 * Registers the handler of `port`; returns a function that removes it. A port has one handler. A port that
	 * `repliesAfterCancel` still sends its reply after the runtime cancelled the call: the runtime keeps such a call open
	 * for the reply (a request aborted by the host answers with the message it had, a tool that stops answers with its own result).
	 */
	register<P extends HostPortName>(
		port: P,
		handler: HostPortHandler<P>,
		options: { repliesAfterCancel?: boolean } = {},
	): () => void {
		if (this.#handlers.has(port)) throw new Error(`host port already registered: ${port}`);
		this.#handlers.set(port, handler as AnyHandler);
		if (options.repliesAfterCancel) this.#repliesAfterCancel.add(port);
		return () => {
			if (this.#handlers.get(port) !== handler) return;
			this.#handlers.delete(port);
			this.#repliesAfterCancel.delete(port);
		};
	}

	/**
	 * Captures the caller's async context for the calls of `runId` in the registry's own scope. Callers that share
	 * the registry with others (pool executors) use their own `HostRunScope` and pass it to `dispatch` instead.
	 */
	beginRun(runId: string): void {
		this.#defaultRuns.begin(runId);
	}

	endRun(runId: string): void {
		this.#defaultRuns.end(runId);
	}

	/** The owning run ended. No further cancellation frames can reach these services. */
	abortAll(reason: Error): void {
		for (const controller of this.#calls.values()) controller.abort(reason);
		this.#calls.clear();
	}

	/** Calls still running on the host. */
	get activeCalls(): number {
		return this.#calls.size;
	}

	/** Handles one frame from the runtime. Resolves once a call's reply was sent; never rejects. */
	async dispatch(frame: unknown, send: HostPortSend, runs: HostRunScope = this.#defaultRuns): Promise<void> {
		const parsed = parseHostRuntimeFrame(frame);
		if (!parsed.ok) {
			const callId = hasString(frame, "type") === "host_call" ? hasString(frame, "callId") : undefined;
			if (callId) send(failure(callId, parsed.error));
			return;
		}
		if (parsed.value.type === "host_cancel") {
			this.#cancel(parsed.value);
			return;
		}
		await this.#call(parsed.value, send, runs);
	}

	#cancel({ callId }: HostCancel): void {
		this.#calls.get(callId)?.abort(new Error("host call cancelled"));
	}

	async #call(call: HostCall, send: HostPortSend, runs: HostRunScope): Promise<void> {
		const { callId, runId, port } = call;
		const handler = this.#handlers.get(port);
		if (!handler) {
			send(failure(callId, `no handler registered for host port ${port}`));
			return;
		}
		// Unacknowledged streaming events (`HostPorts::send_delta`) have no pending waiter or cancel channel in Rust.
		if (port === "event" && !call.payload.ack) {
			const ctx: HostCallContext = {
				runId,
				callId,
				signal: NEVER_ABORTED,
				chunk: () => {
					throw new Error("event streams no chunks");
				},
			};
			try {
				await runs.run(runId, async () => handler(call.payload, ctx));
			} catch {
				// `deliverRuntimeEvent` records unacked listener errors on `run.listenerFailure` inside its FIFO queue.
			}
			return;
		}
		if (this.#calls.has(callId)) {
			send(failure(callId, `duplicate host call ${callId}`));
			return;
		}
		const controller = new AbortController();
		this.#calls.set(callId, controller);
		const ctx: HostCallContext = {
			runId,
			callId,
			signal: controller.signal,
			chunk: (payload) => {
				const checked = parseHostChunkPayload(port, payload);
				if (!checked.ok) throw new Error(checked.error);
				if (controller.signal.aborted) return false;
				return send({ type: "host_chunk", callId, payload });
			},
		};
		const invoke = async (): Promise<unknown> => handler(call.payload, ctx);
		let reply: HostReply;
		try {
			const payload = await runs.run(runId, invoke);
			const checked = parseHostReplyPayload(port, payload);
			reply = checked.ok ? { type: "host_reply", callId, ok: true, payload } : failure(callId, checked.error);
		} catch (error) {
			reply = failure(callId, errorMessage(error));
		} finally {
			this.#calls.delete(callId);
		}
		// The runtime already dropped a cancelled call, so its reply would only be ignored, unless the port's call stays open.
		if (!controller.signal.aborted || this.#repliesAfterCancel.has(port)) send(reply);
	}
}

function failure(callId: string, message: string): HostReply {
	return { type: "host_reply", callId, ok: false, error: { message } };
}
