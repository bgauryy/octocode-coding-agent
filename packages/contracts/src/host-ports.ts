import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { u32, u64 } from "./integer-bounds.ts";
import { StringEnum } from "./schema.ts";

/**
 * The one callback channel from the Rust runtime to the TypeScript host. Rust sends `host_call` (and `host_cancel`);
 * the host answers with any number of `host_chunk` and exactly one `host_reply`. A port's request says what to do and
 * its reply says what happened: a port never returns a policy choice. The Rust mirror is
 * `crates/octocode-core-contracts/src/host.rs`; the fixtures in `crates/octocode-core-contracts/fixtures/host/` are
 * written by `test/host-ports.test.ts`. Parts the runtime does not decide on (messages, stream events, provider
 * metadata) are `unknown` here and `serde_json::Value` there, and travel untouched.
 */

const closed = { additionalProperties: false } as const;
const id = () => Type.String({ minLength: 1 });
const Json = () => Type.Unknown();

// ---------------------------------------------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------------------------------------------

/** Text and image blocks are typed; any other block (thinking, media, resources) is passed through as it is. */
export const HostContentBlockSchema = Type.Union([
	Type.Object({
		type: Type.Literal("text"),
		text: Type.String(),
		textSignature: Type.Optional(Type.String()),
		annotations: Type.Optional(Type.Unknown()),
	}),
	Type.Object({
		type: Type.Literal("image"),
		data: Type.String(),
		mimeType: Type.String(),
		thoughtSignature: Type.Optional(Type.String()),
	}),
	Type.Object({ type: Type.String({ pattern: "^(?!text$|image$)" }) }, { additionalProperties: true }),
]);
export type HostContentBlock = Static<typeof HostContentBlockSchema>;

/** Token counts a tool or a model reports; `cost` and other provider fields ride along. */
export const HostUsageSchema = Type.Object(
	{
		input: u64(),
		output: u64(),
		cacheRead: u64(),
		cacheWrite: u64(),
		totalTokens: u64(),
		cost: Type.Optional(Type.Unknown()),
	},
	{ additionalProperties: true },
);
export type HostUsage = Static<typeof HostUsageSchema>;

/** What the agent loop consumes from a tool (`AgentToolResult`), with `isError` always stated. */
export const HostToolResultSchema = Type.Object(
	{
		content: Type.Array(HostContentBlockSchema),
		details: Type.Optional(Json()),
		structuredContent: Type.Optional(Json()),
		isError: Type.Boolean(),
		terminate: Type.Optional(Type.Boolean()),
		usage: Type.Optional(HostUsageSchema),
		/** How far a running tool is, set on partial updates (`AgentToolProgress`). */
		progress: Type.Optional(Json()),
	},
	closed,
);
export type HostToolResult = Static<typeof HostToolResultSchema>;

export const HostToolDeclarationSchema = Type.Object(
	{
		name: id(),
		description: Type.String(),
		/** The tool's JSON schema, as the model is shown it. */
		parameters: Json(),
		readOnlyHint: Type.Optional(Type.Boolean()),
	},
	closed,
);
export type HostToolDeclaration = Static<typeof HostToolDeclarationSchema>;

export const HostErrorSchema = Type.Object({ message: Type.String(), kind: Type.Optional(Type.String()) }, closed);
export type HostError = Static<typeof HostErrorSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------------------------

const EchoRequest = Json();
const EchoChunk = Json();
const EchoReply = Json();

const ToolExecuteRequest = Type.Object(
	{ toolCallId: id(), name: id(), input: Json(), early: Type.Optional(Type.Boolean()) },
	closed,
);
const ToolExecuteChunk = Type.Object({ partial: HostToolResultSchema }, closed);

const GateAskRequest = Type.Object(
	{
		toolCallId: id(),
		name: id(),
		input: Json(),
		kind: StringEnum(["dialog", "hook", "judge"] as const),
		reason: Type.Optional(Type.String()),
	},
	closed,
);
const GateAskReply = Type.Object(
	{
		allowed: Type.Boolean(),
		reason: Type.Optional(Type.String()),
		/** The arguments a hook rewrote; absent when they are unchanged. */
		input: Type.Optional(Json()),
	},
	closed,
);

const ModelStreamRequest = Type.Object(
	{
		model: Type.Object({ provider: id(), id: id(), api: id() }, closed),
		systemPrompt: Type.String(),
		/** Host messages, opaque to the runtime. */
		messages: Type.Array(Json()),
		tools: Type.Array(HostToolDeclarationSchema),
		options: Type.Object(
			{
				thinking: Type.Optional(Type.String()),
				maxTokens: Type.Optional(u32(1)),
				promptCacheKey: Type.Optional(Type.String()),
				cacheRetention: Type.Optional(Type.String()),
				toolChoice: Type.Optional(StringEnum(["auto", "none"] as const)),
			},
			closed,
		),
	},
	closed,
);
const ModelStreamChunk = Type.Object({ event: Json() }, closed);
/** The part of the final assistant message the runtime decides on. */
export const HostNormalizedMessageSchema = Type.Object(
	{
		text: Type.String(),
		toolCalls: Type.Array(Type.Object({ id: id(), name: id(), arguments: Json() }, closed)),
		stopReason: Type.String(),
		usage: Type.Object(
			{
				input: u64(),
				output: u64(),
				cacheRead: u64(),
				cacheWrite: u64(),
				totalTokens: u64(),
				cost: Type.Optional(Type.Number({ minimum: 0 })),
			},
			closed,
		),
		errorKind: Type.Optional(Type.String()),
		errorMessage: Type.Optional(Type.String()),
		retryAfterMs: Type.Optional(u64()),
	},
	closed,
);
export type HostNormalizedMessage = Static<typeof HostNormalizedMessageSchema>;
const ModelStreamReply = Type.Object({ message: Json(), normalized: HostNormalizedMessageSchema }, closed);

const SessionMirrorRequest = Type.Object({ sessionFile: Type.String({ minLength: 1 }) }, closed);
const SessionMirrorReply = Type.Object({}, closed);

/** Request, optional chunk and reply schema of every port, keyed by the port's wire name. */
export const HOST_PORT_SCHEMAS = {
	echo: { request: EchoRequest, chunk: EchoChunk, reply: EchoReply },
	"tool.execute": { request: ToolExecuteRequest, chunk: ToolExecuteChunk, reply: HostToolResultSchema },
	"gate.ask": { request: GateAskRequest, chunk: undefined, reply: GateAskReply },
	"model.stream": { request: ModelStreamRequest, chunk: ModelStreamChunk, reply: ModelStreamReply },
	"session.mirror": { request: SessionMirrorRequest, chunk: undefined, reply: SessionMirrorReply },
} as const satisfies Record<string, { request: TSchema; chunk: TSchema | undefined; reply: TSchema }>;

type PortSchemas = typeof HOST_PORT_SCHEMAS;
export type HostPortName = keyof PortSchemas;
export const HOST_PORT_NAMES = Object.keys(HOST_PORT_SCHEMAS) as HostPortName[];
export const HostPortNameSchema = StringEnum(HOST_PORT_NAMES);

export type HostRequest<P extends HostPortName> = Static<PortSchemas[P]["request"]>;
export type HostChunkPayload<P extends HostPortName> = PortSchemas[P]["chunk"] extends TSchema
	? Static<PortSchemas[P]["chunk"]>
	: never;
export type HostReplyPayload<P extends HostPortName> = Static<PortSchemas[P]["reply"]>;

// ---------------------------------------------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------------------------------------------

/** Rust to host: run `port` with `payload` on behalf of `runId`. A handler is typed by its port. */
export type HostCall = {
	[P in HostPortName]: { type: "host_call"; callId: string; runId: string; port: P; payload: HostRequest<P> };
}[HostPortName];
/** Rust to host: the run was cancelled or the call timed out. */
export interface HostCancel {
	type: "host_cancel";
	callId: string;
}
/** Host to Rust: a stream delta or tool progress for `callId`. */
export interface HostChunk {
	type: "host_chunk";
	callId: string;
	payload: unknown;
}
/** Host to Rust: the end of `callId`, with what happened. */
export type HostReply =
	| { type: "host_reply"; callId: string; ok: true; payload: unknown }
	| { type: "host_reply"; callId: string; ok: false; error: HostError };

export const HostCancelSchema = Type.Object({ type: Type.Literal("host_cancel"), callId: id() }, closed);
export const HostChunkSchema = Type.Object({ type: Type.Literal("host_chunk"), callId: id(), payload: Json() }, closed);
export const HostReplySchema = Type.Union([
	Type.Object({ type: Type.Literal("host_reply"), callId: id(), ok: Type.Literal(true), payload: Json() }, closed),
	Type.Object(
		{ type: Type.Literal("host_reply"), callId: id(), ok: Type.Literal(false), error: HostErrorSchema },
		closed,
	),
]);

/** The frame for one port's call, with its payload checked against that port's request schema. */
export const hostCallSchema = <P extends HostPortName>(port: P) =>
	Type.Object(
		{
			type: Type.Literal("host_call"),
			callId: id(),
			runId: id(),
			port: Type.Literal(port),
			payload: HOST_PORT_SCHEMAS[port].request,
		},
		closed,
	);

export type HostParse<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function check<T>(schema: TSchema, value: unknown, label: string): HostParse<T> {
	const [first] = Value.Errors(schema, value);
	return first ? fail(`${label}: ${first.instancePath || "/"} ${first.message}`) : { ok: true, value: value as T };
}

const isPort = (value: unknown): value is HostPortName =>
	typeof value === "string" && Object.hasOwn(HOST_PORT_SCHEMAS, value);

const frameType = (value: unknown): unknown =>
	typeof value === "object" && value !== null ? (value as { type?: unknown }).type : undefined;

/** A frame Rust sent: `host_call` (payload checked against its port) or `host_cancel`. */
export function parseHostRuntimeFrame(value: unknown): HostParse<HostCall | HostCancel> {
	switch (frameType(value)) {
		case "host_cancel":
			return check<HostCancel>(HostCancelSchema, value, "host_cancel");
		case "host_call": {
			const port = (value as { port?: unknown }).port;
			if (!isPort(port)) return fail(`host_call: unknown port ${JSON.stringify(port)}`);
			return check<HostCall>(hostCallSchema(port), value, `host_call ${port}`);
		}
		default:
			return fail(`unknown frame type ${JSON.stringify(frameType(value))}`);
	}
}

/**
 * A frame the host sent: `host_chunk` or `host_reply`. They carry no port, so a caller that knows the call's port
 * passes it and the payload is checked against that port's chunk or reply schema too.
 */
export function parseHostReplyFrame(value: unknown, port?: HostPortName): HostParse<HostChunk | HostReply> {
	const type = frameType(value);
	if (type === "host_chunk") {
		const chunk = check<HostChunk>(HostChunkSchema, value, "host_chunk");
		return chunk.ok && port ? hostPayloadResult(chunk, parseHostChunkPayload(port, chunk.value.payload)) : chunk;
	}
	if (type === "host_reply") {
		const reply = check<HostReply>(HostReplySchema, value, "host_reply");
		if (!reply.ok || !port || !reply.value.ok) return reply;
		return hostPayloadResult(reply, parseHostReplyPayload(port, reply.value.payload));
	}
	return fail(`unknown frame type ${JSON.stringify(type)}`);
}

function hostPayloadResult<T>(frame: HostParse<T>, payload: HostParse<unknown>): HostParse<T> {
	return payload.ok ? frame : fail(payload.error);
}

/** A chunk payload for `port`; a port that streams nothing refuses every chunk. */
export function parseHostChunkPayload<P extends HostPortName>(
	port: P,
	payload: unknown,
): HostParse<HostChunkPayload<P>> {
	const schema: TSchema | undefined = HOST_PORT_SCHEMAS[port].chunk;
	return schema ? check(schema, payload, `${port} chunk`) : fail(`${port} streams no chunks`);
}

/** A reply payload for `port`. */
export function parseHostReplyPayload<P extends HostPortName>(
	port: P,
	payload: unknown,
): HostParse<HostReplyPayload<P>> {
	return check(HOST_PORT_SCHEMAS[port].reply, payload, `${port} reply`);
}
