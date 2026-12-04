import type { Writable } from "node:stream";
import { parseEvent } from "../events.ts";
import type { ChildCommands, ChildEvent, ChildEventSource } from "../supervisor/ports.ts";
import { MAX_EVENT_BYTES } from "./outcome.ts";

/**
 * The events of a process child: JSON lines written to its stdout. `write` takes the chunks as they arrive, calls the
 * listeners with each complete line that parses, and returns the failure when one frame outgrows `MAX_EVENT_BYTES`
 * (a malformed child must not grow an unterminated frame forever).
 */
export class RpcEventSource implements ChildEventSource {
	private readonly listeners = new Set<(event: ChildEvent) => void>();
	private buffer = "";
	private frameBytes = 0;

	subscribe(listener: (event: ChildEvent) => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	write(chunk: string): Error | undefined {
		let start = 0;
		while (start < chunk.length) {
			const newline = chunk.indexOf("\n", start);
			const part = chunk.slice(start, newline < 0 ? undefined : newline);
			this.frameBytes += Buffer.byteLength(part);
			if (this.frameBytes > MAX_EVENT_BYTES) {
				this.buffer = "";
				return new Error(`Subagent JSON event exceeds ${MAX_EVENT_BYTES} bytes`);
			}
			this.buffer += part;
			if (newline < 0) break;
			this.line(this.buffer);
			this.buffer = "";
			this.frameBytes = 0;
			start = newline + 1;
		}
		return undefined;
	}

	/** The last line, written without its newline when the stream ended. */
	flush(): void {
		if (this.buffer.trim()) this.line(this.buffer);
	}

	private line(text: string): void {
		const event = parseEvent(text);
		if (event) for (const listener of this.listeners) listener(event);
	}
}

/** The commands of a process child: JSON lines written to its stdin. */
export function rpcCommands(stdin: Writable): ChildCommands & { closeInput(): void } {
	// A write to a child that already exited fails with EPIPE; its exit settles the run.
	stdin.on("error", () => undefined);
	const send = (command: Record<string, unknown>): boolean => {
		if (stdin.destroyed || stdin.writableEnded) return false;
		stdin.write(`${JSON.stringify(command)}\n`);
		return true;
	};
	return {
		prompt: (message) => send({ type: "prompt", message }),
		steer: (message, options) =>
			send({ type: "steer", message, ...(options?.toolChoice ? { toolChoice: options.toolChoice } : {}) }),
		followUp: (message) => send({ type: "follow_up", message }),
		abort: () => send({ type: "abort", holdShutdown: true }),
		answerUi: (response) => void send({ type: "extension_ui_response", ...response }),
		/** Closing stdin is how an RPC child is told to shut down in order. */
		closeInput: () => {
			if (!stdin.destroyed && !stdin.writableEnded) stdin.end();
		},
	};
}
