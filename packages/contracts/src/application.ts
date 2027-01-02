import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { Type, type Static } from "typebox";
import {
	ApplicationAssetSchema,
	ApplicationContentBlockSchema,
	type ApplicationAsset,
	type ApplicationAssetInput,
	type ApplicationAssetPayload,
} from "./content.ts";
import { u64 } from "./integer-bounds.ts";
import { ApplicationActivitySchema, type ApplicationActivity } from "./application-activity.ts";
export { ApplicationActivitySchema, type ApplicationActivity } from "./application-activity.ts";
import { AwaitingSchema } from "./application-awaiting.ts";
import {
	ApplicationPhaseSchema,
	RunSettledEventSchema,
	SessionStatusEventSchema,
	sessionStatusSnapshotFields,
} from "./application-phase.ts";
import { ReplySchema } from "./question.ts";
import type { WarningsSnapshot } from "./warnings.ts";
import {
	ApplicationCapabilitySchema,
	ApplicationModelSchema,
	applicationCommandIdentity,
	applicationModelSnapshotFields,
	modelCommandFields,
	SessionModelsEventSchema,
	SessionQuotaEventSchema,
	SessionUsageEventSchema,
	SetModelCommandSchema,
	SetThinkingCommandSchema,
} from "./application-model.ts";
export * from "./application-model.ts";
import {
	ApplicationErrorSchema,
	ApplicationToolSchema,
	MessageSchema,
	OrderSchema,
	ReceiptSchema,
	toolData,
} from "./application-item.ts";
export { ApplicationErrorSchema, ApplicationToolSchema, type ApplicationError } from "./application-item.ts";

export const APPLICATION_PROTOCOL_VERSION = 1 as const;
const identity = applicationCommandIdentity;
export const ApplicationCommandSchema = Type.Union([
	Type.Object(
		{
			...identity,
			action: Type.Union([Type.Literal("prompt"), Type.Literal("steer"), Type.Literal("followUp")]),
			text: Type.String({ maxLength: 64000 }),
			attachments: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 20 })),
		},
		{
			additionalProperties: false,
			anyOf: [
				{ properties: { text: { minLength: 1 } } },
				{ required: ["attachments"], properties: { attachments: { minItems: 1 } } },
			],
		},
	),
	Type.Object(
		{
			...identity,
			action: Type.Literal("abort"),
			runId: Type.String({ minLength: 1 }),
		},
		{ additionalProperties: false },
	),
	// An answer to the blocking dialog `awaiting` names: one of its options, or text where it accepts text.
	Type.Object(
		{
			...identity,
			action: Type.Literal("answer"),
			dialogId: Type.String({ minLength: 1, maxLength: 64 }),
			choice: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
			text: Type.Optional(Type.String({ maxLength: 4000 })),
			/** The answers to a dialog that asks typed questions (`awaiting.questions`): one reply per question id, picks by option id. */
			replies: Type.Optional(Type.Array(ReplySchema, { maxItems: 8 })),
		},
		{
			additionalProperties: false,
			oneOf: [{ required: ["choice"] }, { required: ["text"] }, { required: ["replies"] }],
		},
	),
	// The person started answering the dialog `awaiting` names: the host stops any countdown over it (askUser's `timeout`).
	Type.Object(
		{ ...identity, action: Type.Literal("hold"), dialogId: Type.String({ minLength: 1, maxLength: 64 }) },
		{ additionalProperties: false },
	),
	SetModelCommandSchema,
	SetThinkingCommandSchema,
]);
export type ApplicationCommand = Static<typeof ApplicationCommandSchema>;
export type ApplicationCursor = Static<typeof ApplicationCursorSchema>;
export type ApplicationMessage = Static<typeof MessageSchema>;
export type ApplicationReceipt = Static<typeof ReceiptSchema>;
export type ApplicationTool = Static<typeof ApplicationToolSchema>;
export type ApplicationEvent = Static<typeof ApplicationEventSchema>;
export type ApplicationAwaiting = Static<typeof AwaitingSchema>;
export { isPendingApplicationPhase, isTerminalApplicationPhase, type ApplicationPhase } from "./application-phase.ts";
export type ApplicationSnapshot = Static<typeof ApplicationSnapshotSchema>;
export type ApplicationFrame = Static<typeof ApplicationFrameSchema>;
export interface ApplicationConnection extends AsyncIterable<ApplicationFrame> {
	execute(command: ApplicationCommand): Promise<ApplicationReceipt>;
	close(): void;
}
export interface ApplicationPort {
	connect(options?: { sessionId?: string; cursor?: ApplicationCursor }): ApplicationConnection;
	execute(command: ApplicationCommand): Promise<ApplicationReceipt>;
	readAsset?(
		id: string,
		sessionId?: string,
	): ApplicationAssetPayload | undefined | Promise<ApplicationAssetPayload | undefined>;
	uploadAsset?(input: ApplicationAssetInput, sessionId?: string): ApplicationAsset | Promise<ApplicationAsset>;
	history?(options?: {
		before?: string;
		activityBefore?: string;
		limit?: number;
		sessionId?: string;
	}): ApplicationHistory | Promise<ApplicationHistory>;
	readWarnings?(sessionId?: string): WarningsSnapshot | Promise<WarningsSnapshot>;
}

const activityState = {
	activities: Type.Optional(Type.Array(ApplicationActivitySchema)),
	activityBefore: Type.Optional(Type.String()),
	hasMoreActivities: Type.Optional(Type.Boolean()),
};
export const ApplicationEventSchema = Type.Union([
	ApplicationErrorSchema,
	Type.Object({ type: Type.Literal("session.model"), model: Type.Optional(ApplicationModelSchema) }),
	Type.Object({ type: Type.Literal("session.activity"), activity: ApplicationActivitySchema }),
	Type.Object({
		type: Type.Literal("session.reset"),
		messages: Type.Array(MessageSchema),
		tools: Type.Array(ApplicationToolSchema),
		errors: Type.Optional(Type.Array(ApplicationErrorSchema)),
		...activityState,
	}),
	Type.Object({
		type: Type.Union([Type.Literal("message.started"), Type.Literal("message.completed")]),
		message: MessageSchema,
	}),
	Type.Object({
		type: Type.Literal("message.delta"),
		messageId: Type.String(),
		delta: Type.String(),
		/**
		 * Append-only form: `delta` extends `content[index]` (see `appendApplicationMessage`) and `text`, `content` and
		 * `full` are omitted. Without it, `text`, `content` and `full` replace the message's.
		 */
		block: Type.Optional(
			Type.Object({
				index: Type.Integer({ minimum: 0 }),
				length: Type.Integer({ minimum: 0 }),
				full: Type.Optional(ApplicationAssetSchema),
			}),
		),
		text: Type.Optional(Type.String()),
		/** Authoritative ordered blocks, including reasoning and non-text updates. */
		content: Type.Optional(Type.Array(ApplicationContentBlockSchema)),
		full: Type.Optional(ApplicationAssetSchema),
	}),
	Type.Object({
		type: Type.Union([Type.Literal("tool.started"), Type.Literal("tool.progress"), Type.Literal("tool.completed")]),
		toolCallId: Type.String(),
		toolName: Type.String(),
		order: OrderSchema,
		/** A short, redacted label from the call's arguments (a path, command or query); sent with tool.started. */
		hint: Type.Optional(Type.String({ maxLength: 200 })),
		text: Type.Optional(Type.String()),
		failed: Type.Optional(Type.Boolean()),
		...toolData,
	}),
	Type.Object({ type: Type.Literal("run.started"), runId: Type.String() }),
	RunSettledEventSchema,
	Type.Object({
		type: Type.Literal("queue.changed"),
		steering: Type.Array(Type.String()),
		followUp: Type.Array(Type.String()),
	}),
	SessionStatusEventSchema,
	Type.Object({
		type: Type.Literal("session.awaiting"),
		/** The blocking dialog now open; absent when none is. */
		awaiting: Type.Optional(AwaitingSchema),
	}),
	Type.Object({
		type: Type.Literal("session.phase"),
		/** What the session is doing now; a run that settled while agents or timers remain is `waiting` or `scheduled`, not done. */
		phase: ApplicationPhaseSchema,
		/** While the phase is not terminal: when the job it belongs to started (ms since the epoch). */
		jobStartedAt: Type.Optional(Type.Number()),
	}),
	Type.Object({
		type: Type.Literal("command.receipt"),
		receipt: ReceiptSchema,
	}),
	SessionUsageEventSchema,
	SessionQuotaEventSchema,
	SessionModelsEventSchema,
]);
export const ApplicationCursorSchema = Type.Object({
	sessionId: Type.String(),
	epoch: Type.String(),
	sequence: u64(),
});
export const ApplicationSnapshotSchema = Type.Object({
	...activityState,
	model: Type.Optional(ApplicationModelSchema),
	errors: Type.Optional(Type.Array(ApplicationErrorSchema)),
	tools: Type.Optional(Type.Array(ApplicationToolSchema)),
	...sessionStatusSnapshotFields,
	awaiting: Type.Optional(AwaitingSchema),
	/** Absent until the host publishes one (an older host never does). */
	phase: Type.Optional(ApplicationPhaseSchema),
	jobStartedAt: Type.Optional(Type.Number()),
	sessionId: Type.String(),
	runId: Type.Optional(Type.String()),
	messages: Type.Array(MessageSchema),
	streaming: Type.Boolean(),
	steering: Type.Array(Type.String()),
	followUp: Type.Array(Type.String()),
	receipts: Type.Array(ReceiptSchema),
	capabilities: Type.Array(ApplicationCapabilitySchema),
	...applicationModelSnapshotFields,
});
const frameFields = {
	protocolVersion: Type.Literal(APPLICATION_PROTOCOL_VERSION),
	cursor: ApplicationCursorSchema,
	at: Type.Number(),
};

export interface ApplicationHistory {
	messages: ApplicationMessage[];
	tools: ApplicationTool[];
	before?: string;
	hasMore: boolean;
	activities?: ApplicationActivity[];
	activityBefore?: string;
	hasMoreActivities?: boolean;
}
export const ApplicationFrameSchema = Type.Union([
	Type.Object({
		...frameFields,
		type: Type.Literal("snapshot"),
		snapshot: ApplicationSnapshotSchema,
	}),
	Type.Object({
		...frameFields,
		type: Type.Literal("event"),
		/** Inclusive first sequence represented by a coalesced delta (joined appends, or the latest full text); omitted otherwise. */
		fromSequence: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
		event: ApplicationEventSchema,
	}),
	Type.Object({ ...frameFields, type: Type.Literal("resumed") }),
	Type.Object({
		...frameFields,
		type: Type.Literal("resync"),
		reason: Type.Union([Type.Literal("overflow"), Type.Literal("session-changed")]),
	}),
]);

let applicationFrameChecker: ReturnType<typeof Compile> | undefined;
let applicationMessageChecker: ReturnType<typeof Compile> | undefined;
let applicationToolChecker: ReturnType<typeof Compile> | undefined;

export function parseApplicationFrame(value: unknown): ApplicationFrame | undefined {
	applicationFrameChecker ??= Compile(ApplicationFrameSchema);
	return applicationFrameChecker.Check(value) ? (value as ApplicationFrame) : undefined;
}

export function parseApplicationMessage(value: unknown): ApplicationMessage | undefined {
	applicationMessageChecker ??= Compile(MessageSchema);
	return applicationMessageChecker.Check(value) ? (value as ApplicationMessage) : undefined;
}

export function parseApplicationTool(value: unknown): ApplicationTool | undefined {
	applicationToolChecker ??= Compile(ApplicationToolSchema);
	return applicationToolChecker.Check(value) ? (value as ApplicationTool) : undefined;
}

export type ApplicationOperation<Operations> = {
	[K in keyof Operations]: Operations[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Operations];
export type ApplicationOperationArgs<Operations, K extends ApplicationOperation<Operations>> = Operations[K] extends (
	...args: infer Args
) => unknown
	? Args
	: never;
export type ApplicationOperationResult<Operations, K extends ApplicationOperation<Operations>> = Operations[K] extends (
	...args: never[]
) => infer Result
	? Result
	: never;

/** Copied host snapshots; subscribing does not start work or transfer mutation authority to a view. */
export interface ApplicationStateSource {
	getSnapshot(): ApplicationSnapshot;
	subscribeState(listener: (snapshot: ApplicationSnapshot) => void): () => void;
}

export interface LocalApplicationPort<Event, Operations> extends ApplicationPort, ApplicationStateSource {
	subscribeNative(listener: (event: Event) => void): () => void;
	invoke<K extends ApplicationOperation<Operations>>(
		operation: K,
		...args: ApplicationOperationArgs<Operations, K>
	): ApplicationOperationResult<Operations, K>;
}

export function applicationCommandFingerprint(command: ApplicationCommand): string {
	return JSON.stringify({
		id: command.id,
		sessionId: command.sessionId,
		action: command.action,
		...(command.action === "setModel" || command.action === "setThinking"
			? modelCommandFields(command)
			: command.action === "abort"
				? { runId: command.runId }
				: command.action === "hold"
					? { dialogId: command.dialogId }
					: command.action === "answer"
						? {
								dialogId: command.dialogId,
								...(command.choice !== undefined ? { choice: command.choice } : {}),
								...(command.text !== undefined ? { text: command.text } : {}),
								...(command.replies !== undefined ? { replies: command.replies } : {}),
							}
						: { text: command.text, ...(command.attachments?.length ? { attachments: command.attachments } : {}) }),
	});
}
