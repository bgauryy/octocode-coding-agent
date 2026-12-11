import { Type, type Static } from "typebox";
import { ApplicationAssetSchema, ApplicationContentBlockSchema } from "./content.ts";
import { u64 } from "./integer-bounds.ts";
import { ApplicationErrorKindSchema } from "./application-model.ts";
import { ApplicationToolProgressSchema } from "./tool-progress.ts";
import { ToolDisplaySchema } from "./tool-display.ts";

/** Where an item first appeared among the session's messages and tools, so a snapshot keeps their interleaving. */
export const OrderSchema = Type.Optional(u64());

export const MessageSchema = Type.Object({
	id: Type.String(),
	role: Type.String(),
	text: Type.String(),
	complete: Type.Boolean(),
	order: OrderSchema,
	content: Type.Optional(Type.Array(ApplicationContentBlockSchema)),
	full: Type.Optional(ApplicationAssetSchema),
	status: Type.Optional(
		Type.Union([
			Type.Literal("streaming"),
			Type.Literal("completed"),
			Type.Literal("failed"),
			Type.Literal("aborted"),
			Type.Literal("interrupted"),
		]),
	),
	timestamp: Type.Optional(Type.Number()),
	durationMs: Type.Optional(Type.Number()),
	provider: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	responseId: Type.Optional(Type.String()),
	stopReason: Type.Optional(Type.String()),
	errorMessage: Type.Optional(Type.String()),
	errorKind: Type.Optional(ApplicationErrorKindSchema),
	/** A failed attempt the session sent again (a retry, a fallback, a recovery): kept with its error, not the turn's outcome. */
	retried: Type.Optional(Type.Boolean()),
	usage: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	toolCallId: Type.Optional(Type.String()),
	customType: Type.Optional(Type.String()),
	/** Host policy for context-only custom messages; consumers must not display false. */
	display: Type.Optional(Type.Boolean()),
	details: Type.Optional(Type.Unknown()),
	/**
	 * Who sent a user or custom message, as its source header names it. The header is the model's: a client reads this and
	 * the body, which `text` and the text blocks carry without the header.
	 */
	origin: Type.Optional(Type.Object({ kind: Type.String(), id: Type.String() })),
	/** What a custom message is called on screen (`customTypeLabel`, or the context row's name). */
	label: Type.Optional(Type.String()),
	/** `context`: injected context drawn as a dim preview row; `notice`: a notice the host wrote, drawn as one dim row. */
	collapse: Type.Optional(Type.Union([Type.Literal("context"), Type.Literal("notice")])),
	/** How a notice ended, from the producer's data (a job's exit, a child's status): never read from its words. */
	tone: Type.Optional(Type.Union([Type.Literal("error"), Type.Literal("warning")])),
	/**
	 * A custom message as its registered renderer describes it: one tool-style card per entry (title, state, outcome,
	 * blocks). A client draws the cards in place of its default `[label]` box, wrapped to its own width.
	 */
	cards: Type.Optional(Type.Array(ToolDisplaySchema)),
});
export const toolData = {
	content: Type.Optional(Type.Array(ApplicationContentBlockSchema)),
	/** Set by partial updates of a running tool that reports progress; a later update or the result replaces it. */
	progress: Type.Optional(ApplicationToolProgressSchema),
	/** How every surface draws the call, built on the host from the tool's arguments and result. */
	display: Type.Optional(ToolDisplaySchema),
	/** When the call started running (ms since the epoch), so views show elapsed time without their own clock state. */
	startedAt: Type.Optional(Type.Number()),
	arguments: Type.Optional(Type.Unknown()),
	parentToolCallId: Type.Optional(Type.String()),
	messageId: Type.Optional(Type.String()),
	durationMs: Type.Optional(Type.Number()),
	structuredContent: Type.Optional(Type.Unknown()),
	details: Type.Optional(Type.Unknown()),
	usage: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	full: Type.Optional(ApplicationAssetSchema),
	/** With status "failed": the tool never ran because its model response failed. Older clients show it as failed. */
	notRun: Type.Optional(Type.Literal(true)),
};
export const ReceiptSchema = Type.Object({
	id: Type.String(),
	status: Type.Union([Type.Literal("accepted"), Type.Literal("completed"), Type.Literal("failed")]),
	message: Type.Optional(Type.String()),
	/** A completed Stop: the queued messages it withdrew (guidance first, then follow-ups) for its sender to restore. */
	withdrawn: Type.Optional(Type.Array(Type.String())),
});
export const ApplicationToolSchema = Type.Object({
	toolCallId: Type.String(),
	order: OrderSchema,
	toolName: Type.String(),
	hint: Type.Optional(Type.String({ maxLength: 200 })),
	text: Type.String(),
	status: Type.Union([Type.Literal("running"), Type.Literal("completed"), Type.Literal("failed")]),
	...toolData,
});
export const ApplicationErrorSchema = Type.Object({
	type: Type.Literal("application.error"),
	id: Type.String(),
	code: Type.Literal("content-unavailable"),
	message: Type.String({ maxLength: 1000 }),
});
export type ApplicationError = Static<typeof ApplicationErrorSchema>;
