/**
 * What the transcript knows about a streamed update besides its display event. The provider extends its partial
 * message as pieces arrive, ahead of the updates still waiting to be delivered, so the source can already hold text
 * whose deltas come later: positions are tracked from the deltas themselves, and the source only confirms them.
 */
export interface StreamHint {
	/** The block a text or thinking delta extended, and the raw text it added. */
	append?: { index: number; delta: string };
	/** The block a text or thinking start opened: its deltas begin at raw offset 0. */
	started?: number;
	/** The block whose text is final. */
	ended?: number;
	/** The raw text length of a block of the source message now, later deltas included. */
	rawLength(index: number): number | undefined;
	/** Whether the delta of `append` is the raw text of its block at `offset`. */
	appendsAt(offset: number): boolean;
}

const never = () => false;

/** The hint for a provider update of `source`, the partial message the provider extends in place. */
export function streamHint(
	source: unknown,
	update: { type: string; contentIndex?: number; delta?: string },
): StreamHint {
	const content = (source as { content?: unknown } | undefined)?.content;
	const blocks = Array.isArray(content) ? (content as unknown[]) : undefined;
	const rawText = (index: number) => {
		const block = blocks?.[index] as { type?: unknown; text?: unknown; thinking?: unknown } | undefined;
		const text = block?.type === "thinking" ? block.thinking : block?.text;
		return typeof text === "string" ? text : undefined;
	};
	const rawLength = (index: number) => rawText(index)?.length;
	const index = update.contentIndex;
	if (typeof index !== "number") return { rawLength, appendsAt: never };
	const delta = update.delta;
	if (blocks && typeof delta === "string" && (update.type === "text_delta" || update.type === "thinking_delta")) {
		const appendsAt = (offset: number) => {
			const text = rawText(index);
			return text !== undefined && offset + delta.length <= text.length && text.startsWith(delta, offset);
		};
		return { rawLength, appendsAt, append: { index, delta } };
	}
	if (update.type === "text_start" || update.type === "thinking_start")
		return { rawLength, appendsAt: never, started: index };
	if (update.type === "text_end" || update.type === "thinking_end")
		return { rawLength, appendsAt: never, ended: index };
	return { rawLength, appendsAt: never };
}
