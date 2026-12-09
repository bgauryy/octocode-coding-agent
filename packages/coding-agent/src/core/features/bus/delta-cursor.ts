/** The part of a streaming update a cursor reads: the message so far and which block the update is about. */
interface Update {
	message?: object | null;
	assistantMessageEvent: { type: string; contentIndex?: number; delta?: string };
}

/**
 * The text of a streamed block a sampled `message_update` handler has not seen. Every update carries the message so
 * far, so a stream crossing one update in many hears the same text as one crossing every delta.
 */
export class DeltaCursor {
	private seen = new Map<number, number>();

	reset(): void {
		this.seen.clear();
	}

	/** The unseen text of the block this `text_delta` or `thinking_delta` update is about; "" for any other update. */
	take(event: Update): string {
		const update = event.assistantMessageEvent;
		const index = update.contentIndex;
		if (index === undefined || (update.type !== "text_delta" && update.type !== "thinking_delta")) return "";
		const content = (event.message as { content?: unknown } | undefined)?.content;
		const block = Array.isArray(content)
			? (content[index] as { text?: unknown; thinking?: unknown } | undefined)
			: undefined;
		const whole = update.type === "text_delta" ? block?.text : block?.thinking;
		// A message that does not carry its blocks: the delta is all there is.
		if (typeof whole !== "string") return update.delta ?? "";
		const from = this.seen.get(index) ?? 0;
		this.seen.set(index, whole.length);
		return whole.slice(from > whole.length ? 0 : from);
	}
}
