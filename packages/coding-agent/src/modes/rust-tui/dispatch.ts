import {
	TerminalResponseDataSchemas,
	type TerminalClientFrame,
	type TerminalHostFrame,
} from "@octocodeai/octocode-contracts";
import { clientFrameChars } from "./frame-queue.ts";

interface Ports {
	handle(frame: TerminalClientFrame): Promise<void>;
	send(frame: TerminalHostFrame): void;
	closed(): boolean;
	track(task: Promise<void>): void;
	overloaded(error: Error): void;
}

interface Pool {
	count: number;
	chars: number;
}
const NORMAL_COUNT = 64;
const NORMAL_CHARS = 4 * 1024 * 1024;
const CONTROL_COUNT = 16;
const CONTROL_CHARS = 1024 * 1024;
const PENDING_COUNT = 16;
const PENDING_CHARS = 1024 * 1024;
const BUSY = "The terminal host is busy. The request was not started; retry after pending work finishes.";

/** Stop and dialog replies must not wait for capacity occupied by commands that need their answers. */
function isControl(frame: TerminalClientFrame): boolean {
	return (
		frame.type === "ui.response" ||
		frame.type === "ui.hold" ||
		(frame.type === "app" && frame.command.action === "abort") ||
		(frame.type === "invoke" && (frame.op === "stopActiveWork" || frame.op === "abortCompaction")) ||
		(frame.type === "rpc" && ["clear_queue", "abort_retry", "abort_bash"].includes(frame.command.type))
	);
}

/** Only state reports can replace an earlier report; keys and clicks must each be delivered. */
function stateKey(frame: TerminalClientFrame): string | undefined {
	switch (frame.type) {
		case "focus":
		case "keypress-activity":
		case "terminal.appearance":
		case "terminal.size":
		case "editor.change":
		case "resync":
			return frame.type;
		case "panel.size":
			return `${frame.type}:${frame.id}`;
		default:
			return undefined;
	}
}

/** Bounds work after frames leave the socket queue, including commands held in the existing serialized turn chain. */
export class FrameDispatcher {
	private readonly normal: Pool = { count: 0, chars: 0 };
	private readonly control: Pool = { count: 0, chars: 0 };
	private readonly pending = new Map<string, TerminalClientFrame>();
	private pendingChars = 0;
	private readonly ports: Ports;

	constructor(ports: Ports) {
		this.ports = ports;
	}

	/** Every admitted task belongs to the host, including state reports deferred until capacity returns. */
	dispatch(frame: TerminalClientFrame): Promise<void> | undefined {
		if (this.ports.closed()) return undefined;
		const key = stateKey(frame);
		if (key !== undefined && this.pending.has(key)) {
			this.refuse(frame);
			this.flush();
			return undefined;
		}
		const urgent = isControl(frame);
		const pool = urgent ? this.control : this.normal;
		const chars = clientFrameChars(frame);
		const countLimit = urgent ? CONTROL_COUNT : NORMAL_COUNT;
		const charLimit = urgent ? CONTROL_CHARS : NORMAL_CHARS;
		// A single valid large frame can run alone; a second one cannot multiply its retained text.
		if (pool.count >= countLimit || (pool.count > 0 && pool.chars + chars > charLimit)) {
			if (urgent) this.ports.overloaded(new Error("The terminal client exceeded its pending control-request limit"));
			else this.refuse(frame);
			return undefined;
		}
		pool.count++;
		pool.chars += chars;
		const task = Promise.resolve()
			.then(() => {
				if (!this.ports.closed()) return this.ports.handle(frame);
			})
			.finally(() => {
				pool.count--;
				pool.chars -= chars;
				if (!urgent) this.flush();
			});
		this.ports.track(task);
		return task;
	}

	private refuse(frame: TerminalClientFrame): void {
		if ("id" in frame && Object.hasOwn(TerminalResponseDataSchemas, frame.type)) {
			this.ports.send({ type: "response", id: frame.id, ok: false, error: BUSY });
			return;
		}
		const key = stateKey(frame);
		if (key !== undefined) {
			const previous = this.pending.get(key);
			const chars = this.pendingChars - (previous ? clientFrameChars(previous) : 0) + clientFrameChars(frame);
			if ((previous || this.pending.size < PENDING_COUNT) && chars <= PENDING_CHARS) {
				this.pending.set(key, frame);
				this.pendingChars = chars;
				return;
			}
		}
		this.ports.overloaded(new Error(`The terminal client exceeded its pending ${frame.type} limit`));
	}

	private flush(): void {
		if (this.ports.closed()) {
			this.pending.clear();
			this.pendingChars = 0;
			return;
		}
		for (const [key, frame] of this.pending) {
			const chars = clientFrameChars(frame);
			if (this.normal.count >= NORMAL_COUNT || (this.normal.count > 0 && this.normal.chars + chars > NORMAL_CHARS))
				return;
			this.pending.delete(key);
			this.pendingChars -= chars;
			void this.dispatch(frame); // dispatch registers the task with the host before returning it.
		}
	}
}
