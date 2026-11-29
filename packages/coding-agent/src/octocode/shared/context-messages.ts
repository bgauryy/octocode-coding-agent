/** One message of the model's context, by the entry that owns it. */
export interface MessageRef {
	id: string;
	message: unknown;
}

/** The messages of the model's current context (after the last compaction, on this branch), each with the entry that owns it. */
export function contextMessages(ctx: {
	sessionManager: {
		buildSessionProjection(): { entries: readonly { sourceEntry: { id: string }; messages: readonly unknown[] }[] };
	};
}): MessageRef[] {
	return ctx.sessionManager
		.buildSessionProjection()
		.entries.flatMap((entry) => entry.messages.map((message) => ({ id: entry.sourceEntry.id, message })));
}
