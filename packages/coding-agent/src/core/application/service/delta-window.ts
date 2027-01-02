import type { ApplicationFrame } from "@octocodeai/octocode-contracts";
import type { ProjectionFrame } from "../../rust-core/napi-projection-types.ts";
import { cacheApplicationFrame } from "./frames.ts";

/** A view draws at most every 25 ms: deltas closer together than this reach it as one frame. */
const DELTA_WINDOW_MS = 16;

/**
 * The deltas of one message that follow each other: plain appends to one block join into one text; a frame that carries
 * the whole text replaces everything before it, and nothing appends to it after.
 */
class AppendRun {
	readonly first: ProjectionFrame;
	private readonly pieces: string[];
	private last: ProjectionFrame;
	private replaced: boolean;

	constructor(first: ProjectionFrame) {
		this.first = first;
		this.last = first;
		this.pieces = [first.delta ?? ""];
		this.replaced = first.delta == null;
	}

	/** Takes `next` in; false (the run unchanged) when it is another message or block or does not follow the last. */
	add(next: ProjectionFrame): boolean {
		if (next.messageId !== this.first.messageId || next.sequence !== this.last.sequence + 1) return false;
		if (next.delta == null) {
			this.replaced = true;
		} else {
			if (this.replaced || next.block !== this.first.block) return false;
			this.pieces.push(next.delta);
		}
		this.last = next;
		return true;
	}

	/** The run as one frame: a replacing frame's line stands for the run; appends are joined into the first line's frame. */
	frame(parse: (line: string) => ApplicationFrame): ApplicationFrame {
		if (this.last === this.first) return parse(this.first.line);
		const fromSequence = this.first.sequence;
		if (this.replaced) return cacheApplicationFrame({ ...parse(this.last.line), fromSequence } as ApplicationFrame);
		const template = parse(this.first.line);
		const { event } = template as Extract<ApplicationFrame, { type: "event" }>;
		// The last append names the asset of the whole text, which the joined frame shows.
		const full = this.last.hasFull
			? (parse(this.last.line) as Extract<ApplicationFrame, { type: "event" }>).event
			: undefined;
		const lastBlock = (full as { block?: { full?: unknown } } | undefined)?.block;
		const block = (event as { block?: object }).block;
		const joined = {
			...template,
			cursor: { ...template.cursor, sequence: this.last.sequence },
			fromSequence,
			event: {
				...event,
				delta: this.pieces.join(""),
				...(block ? { block: { ...block, ...(lastBlock?.full ? { full: lastBlock.full } : {}) } } : {}),
			},
		} as ApplicationFrame;
		// The pieces were redacted one by one: a secret may span them.
		return cacheApplicationFrame(joined);
	}
}

const TOOL_CALL_ID_PATTERN = /"toolCallId"\s*:\s*"((?:[^"\\]|\\.)*)"/;

function toolProgressCallId(info: ProjectionFrame): string | undefined {
	if (info.kind !== "event" || !info.line.includes('"type":"tool.progress"')) return undefined;
	return TOOL_CALL_ID_PATTERN.exec(info.line)?.[1];
}

/** Consecutive `tool.progress` snapshots of the same `toolCallId`: the latest replaces earlier snapshots in the window. */
class ProgressRun {
	readonly first: ProjectionFrame;
	readonly toolCallId: string;
	private last: ProjectionFrame;

	constructor(first: ProjectionFrame, toolCallId: string) {
		this.first = first;
		this.last = first;
		this.toolCallId = toolCallId;
	}

	add(next: ProjectionFrame, toolCallId: string): boolean {
		if (toolCallId !== this.toolCallId || next.sequence !== this.last.sequence + 1) return false;
		this.last = next;
		return true;
	}

	frame(parse: (line: string) => ApplicationFrame): ApplicationFrame {
		if (this.last === this.first) return parse(this.first.line);
		return cacheApplicationFrame({ ...parse(this.last.line), fromSequence: this.first.sequence } as ApplicationFrame);
	}
}

/**
 * Joins the appends of a stream (and consecutive `tool.progress` snapshots for the same `toolCallId`) that arrive within
 * one window into one frame (`fromSequence` names the first), parsing one line per frame sent. The first frame after a
 * quiet period goes out at once, so the first token/progress has no added latency; frames after it wait for the window
 * to end or for any other frame, which they never overtake.
 */
export class DeltaWindow {
	private readonly send: (frame: ApplicationFrame) => void;
	private readonly parse: (line: string) => ApplicationFrame;
	private readonly onError: (error: unknown) => void;
	private readonly windowMs: number;
	private run: AppendRun | ProgressRun | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private sentAt = Number.NEGATIVE_INFINITY;

	constructor(
		send: (frame: ApplicationFrame) => void,
		parse: (line: string) => ApplicationFrame,
		onError: (error: unknown) => void,
		windowMs = DELTA_WINDOW_MS,
	) {
		this.send = send;
		this.parse = parse;
		this.onError = onError;
		this.windowMs = windowMs;
	}

	/** A frame Rust made, with its meta: only plain appends and consecutive same-call `tool.progress` wait in the window. */
	push(info: ProjectionFrame): void {
		const progressId = info.kind === "delta" ? undefined : toolProgressCallId(info);
		if (info.kind !== "delta" && progressId === undefined) {
			this.flush();
			this.send(this.parse(info.line));
			return;
		}
		if (this.run) {
			const joined =
				this.run instanceof AppendRun
					? info.kind === "delta" && this.run.add(info)
					: progressId !== undefined && this.run.add(info, progressId);
			if (joined) return;
			this.flush();
		}
		const wait = this.sentAt + this.windowMs - Date.now();
		if (wait <= 0) {
			this.sentAt = Date.now();
			this.send(this.parse(info.line));
			return;
		}
		this.run = info.kind === "delta" ? new AppendRun(info) : new ProgressRun(info, progressId!);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			try {
				this.flush();
			} catch (error) {
				this.onError(error);
			}
		}, wait);
		this.timer.unref();
	}

	/** Delivers the pending run now. */
	flush(): void {
		const run = this.run;
		if (!run) return;
		this.run = undefined;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.sentAt = Date.now();
		this.send(run.frame(this.parse));
	}

	/** Delivers what is pending and stops the timer. */
	dispose(): void {
		this.flush();
	}
}
