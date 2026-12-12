import { ToolCallStream } from "../transcript-toolcalls.ts";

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
 * projection holds, by length) crosses whole. A tool call may count growth without sending unchanged arguments.
 * The finished message crosses whole, so the projection always ends with the host's own result.
 */
export class SlimFeed {
	/** Whether the projection holds the streamed assistant message: it got one whole, and none ended since. */
	private held = false;
	/** The raw text length the projection holds of each block, `null` where it is not known to match the message. */
	private lengths: Array<number | null> = [];
	/** One held assistant message. Keep source identity here because the Rust port receives JSON copies. */
	private readonly toolCalls = new ToolCallStream();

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
		if (type === "message_start") this.toolCalls.clear();
		if (
			type === "message_update" &&
			this.held &&
			message?.role === "assistant" &&
			update?.type === "toolcall_delta" &&
			typeof update.contentIndex === "number" &&
			typeof update.delta === "string" &&
			this.toolCalls.skip("active", message, { contentIndex: update.contentIndex, delta: update.delta })
		) {
			// Count this delta in Rust without republishing the previous parse as a fresh argument preview.
			return {
				type,
				assistantMessageEvent: { type: update.type, contentIndex: update.contentIndex, delta: update.delta },
			};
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
		if (this.held) this.toolCalls.record("active", message);
		else this.toolCalls.clear();
		this.lengths = this.held ? (message?.content ?? []).map((each) => textOf(each)?.length ?? null) : [];
		// A delta the message is ahead of leaves its block's length unknown: the next delta goes whole too.
		if (delta && this.held && now !== undefined) this.lengths[delta.contentIndex] = null;
		// A block starts empty for the projection, whatever the message already holds of it.
		const started = type === "message_update" ? startedBlock(update) : undefined;
		if (started !== undefined && this.held && this.lengths[started] !== undefined) this.lengths[started] = 0;
		return event;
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
