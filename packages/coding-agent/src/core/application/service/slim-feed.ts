const TOOL_EVERY_DELTA_UNTIL = 8192;
const TOOL_MIN_GROWTH = 2048;

type Block = { type?: string; text?: string; thinking?: string };
type Update = { type?: string; contentIndex?: number; delta?: string; partial?: { content?: Block[] } };
type Streamed = { role?: string; content?: Block[] };

/** The text a text or thinking block holds, `undefined` for any other block. */
const textOf = (block: Block | undefined): string | undefined =>
	block?.type === "thinking"
		? block.thinking
		: block?.type === "text" || block?.type === undefined
			? block?.text
			: undefined;

/**
 * What the host sends the Rust projection for a session event. A text or thinking delta of a streamed assistant
 * message crosses as the update alone when the projection can follow it from what it holds: the message the host last
 * sent whole, plus the deltas since. A delta the provider's message is ahead of (or that does not extend the block the
 * projection holds, by length) crosses whole, as does every other event. The finished message crosses whole, so the
 * projection's final message is the host's own whatever came before.
 */
export class SlimFeed {
	/** Whether the projection holds the streamed assistant message: it got one whole, and none ended since. */
	private held = false;
	/** The raw text length the projection holds of each block, `null` where it is not known to match the message. */
	private lengths: Array<number | null> = [];
	/** Characters streamed into each tool call's arguments, and as of the last message the projection was sent whole. */
	private streamed: number[] = [];
	private shown: number[] = [];

	next(event: unknown): unknown {
		const {
			type,
			message,
			assistantMessageEvent: update,
		} = event as {
			type?: string;
			message?: Streamed;
			assistantMessageEvent?: Update;
		};
		if (type !== "message_start" && type !== "message_update" && type !== "message_end") return event;
		if (type === "message_start" || type === "message_end") {
			this.streamed = [];
			this.shown = [];
		}
		if (type === "message_update" && this.countsToolDelta(update)) {
			const slim = this.toolDelta(update!, message);
			if (slim) return slim;
		}
		const delta = type === "message_update" ? textDelta(update) : undefined;
		const block = delta ? message?.content?.[delta.contentIndex] : undefined;
		const text = textOf(block);
		const now = text?.length;
		if (
			delta &&
			this.held &&
			text !== undefined &&
			this.lengths[delta.contentIndex] === text.length - delta.delta.length
		) {
			this.lengths[delta.contentIndex] = text.length;
			return {
				type,
				assistantMessageEvent: { type: delta.type, contentIndex: delta.contentIndex, delta: delta.delta },
			};
		}
		this.held = message?.role === "assistant" && type !== "message_end";
		this.lengths = this.held ? (message?.content ?? []).map((each) => textOf(each)?.length ?? null) : [];
		// A delta the message is ahead of leaves its block's length unknown: the next delta goes whole too.
		if (delta && this.held && now !== undefined) this.lengths[delta.contentIndex] = null;
		// A block starts empty for the projection, whatever the message already holds of it.
		const started = type === "message_update" ? startedBlock(update) : undefined;
		if (started !== undefined && this.held && this.lengths[started] !== undefined) this.lengths[started] = 0;
		return event;
	}

	private countsToolDelta(update: Update | undefined): boolean {
		return (
			update?.type === "toolcall_delta" && typeof update.contentIndex === "number" && typeof update.delta === "string"
		);
	}

	/**
	 * A tool call's arguments stream whole, a delta at a time: past `EVERY_DELTA_UNTIL` characters the projection shows
	 * them only as they grow by an eighth (`ToolCallStream` in `octocode-core-app`). A delta it would not show crosses as
	 * the update alone, counted there; any other crosses with the message, as does every update the projection cannot
	 * follow from what it holds.
	 */
	private toolDelta(update: Update, message: Streamed | undefined): object | undefined {
		const index = update.contentIndex!;
		const streamed = (this.streamed[index] ?? 0) + update.delta!.length;
		this.streamed[index] = streamed;
		const shown = this.shown[index] ?? 0;
		const quiet = streamed > TOOL_EVERY_DELTA_UNTIL && streamed - shown < Math.max(TOOL_MIN_GROWTH, shown / 8);
		if (quiet && this.held && Array.isArray(message?.content)) {
			return {
				type: "message_update",
				assistantMessageEvent: { type: update.type, contentIndex: index, delta: update.delta },
			};
		}
		// The message crosses whole: the projection shows the call as it is now.
		this.shown = [...this.streamed];
		return undefined;
	}
}

function startedBlock(update: Update | undefined): number | undefined {
	return (update?.type === "text_start" || update?.type === "thinking_start") && typeof update.contentIndex === "number"
		? update.contentIndex
		: undefined;
}

function textDelta(
	update: Update | undefined,
): (Update & { type: string; contentIndex: number; delta: string }) | undefined {
	return (update?.type === "text_delta" || update?.type === "thinking_delta") &&
		typeof update.contentIndex === "number" &&
		typeof update.delta === "string"
		? (update as Update & { type: string; contentIndex: number; delta: string })
		: undefined;
}

/**
 * The event without the partial message of its update. A `message_update` carries the message whole and the update's
 * own `partial`, a second copy of the same snapshot the projection never reads.
 */
export function withoutPartial(event: unknown): unknown {
	const update = (event as { type?: string; message?: unknown; assistantMessageEvent?: Record<string, unknown> })
		.assistantMessageEvent;
	if (!update || !("partial" in update) || (event as { message?: unknown }).message === undefined) return event;
	const { partial: _partial, ...rest } = update;
	return { ...(event as object), assistantMessageEvent: rest };
}
