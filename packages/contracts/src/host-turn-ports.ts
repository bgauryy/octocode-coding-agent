import { Type, type Static } from "typebox";
import { u32 } from "./integer-bounds.ts";
import { StringEnum } from "./schema.ts";

/**
 * Ports of a host-backed run: the host keeps the canonical messages and the runtime sequences the run, as the agent
 * loop sequences a run. The ports are registered in `host-ports.ts`; the Rust mirror is in
 * `crates/octocode-core-contracts/src/host.rs`.
 */

const closed = { additionalProperties: false } as const;
const Json = () => Type.Unknown();

/** Which queue a batch of input came from: the run's prompt, a steering message or a follow-up. */
export const HostInputKindSchema = StringEnum(["initial", "steer", "followUp"] as const);
export type HostInputKind = Static<typeof HostInputKindSchema>;

/**
 * How a host-backed run is driven, sent with the run's start request (`StartRunRequest.hostTurns`). A run that has it
 * is sequenced by the runtime exactly as the agent loop sequences a run: the host keeps the canonical messages and
 * serves each step through the `turn.prepare`, `turn.begin`, `turn.finish`, `turn.poll`, `tool.prepare`, `tool.execute`, `model.stream` and `event`
 * ports. The `model.stream` request is empty: the host builds the request from its own context.
 */
export const HostTurnsSchema = Type.Object(
	{
		/** The prompt messages the run starts with (host-shaped); empty when the run continues its context. */
		input: Type.Array(Json()),
		inputKind: Type.Optional(HostInputKindSchema),
		/** The run continues the host's context without a new prompt. */
		continueFromContext: Type.Optional(Type.Boolean()),
		/** `sequential` runs the calls of a message one at a time; `parallel` (the default) schedules them. */
		toolExecution: Type.Optional(StringEnum(["parallel", "sequential"] as const)),
		/** Calls whose block ends while the model still streams may start (parallel only). */
		earlyStart: Type.Optional(Type.Boolean()),
		/**
		 * Names a delta lane the host registered with the runtime (`ApplicationProjection.openLane`). A message whose
		 * `model.stream` start chunk says `lane` has its text and thinking deltas applied there by the runtime instead of
		 * crossing to the host as events; the lane's frames reach the host in batches. A name the runtime does not hold
		 * fails the run when a message asks for it.
		 */
		deltaLane: Type.Optional(Type.String()),
	},
	closed,
);
export type HostTurns = Static<typeof HostTurnsSchema>;

/**
 * An agent event, host-shaped (`message_start`, `tool_execution_end`, `turn_end`, ...). With `ack` the runtime waits
 * for the reply before it goes on: the host replies once every listener has handled the event. Without it the reply
 * may come at once. `message_update` and `tool_execution_update` are sent without `ack` once the run is cancelled.
 * A `message_update` whose `assistantMessageEvent` carries a `partial` omits `message`: the streaming message is that
 * `partial`, so it crosses the bridge once per delta.
 */
export const EventRequest = Type.Object({ event: Json(), ack: Type.Boolean() }, closed);
export const EventReply = Type.Object({}, closed);

/**
 * Called before every turn after the first, ahead of that turn's `turn_start` event: the host prepares the next turn
 * (its hook may switch the model or edit the context) and picks up the steering queued while it ran. `pendingInput`
 * is what the runtime already holds for the turn (messages a turn boundary added, then the input it drained); a
 * cancelled run does not prepare a next turn (`aborted`). The runtime then sends `turn_start` (acknowledged) and
 * calls `turn.begin`, which commits the input.
 */
export const TurnPrepareRequest = Type.Object(
	{
		turn: u32(2),
		pendingInput: Type.Array(Json()),
		kind: Type.Optional(HostInputKindSchema),
		aborted: Type.Optional(Type.Boolean()),
	},
	closed,
);
/** `messages`: steering the host picked up while it prepared; the runtime adds it to the turn's input. */
export const TurnPrepareReply = Type.Object({ messages: Type.Optional(Type.Array(Json())) }, closed);

/**
 * Called before each model request, after `turn.prepare` and `turn_start` on later turns. `pendingInput` is what the
 * runtime is about to commit: the run's prompt, steering
 * or follow-up messages the runtime drained, and messages a turn boundary asked to add. The host runs its input and
 * next-turn preparation and replies with the batch to commit (`messages` replaces `pendingInput`; absent keeps it).
 * `stop` or `proceed: false` ends the run after the commit (a cancelled run commits nothing).
 */
export const TurnBeginRequest = Type.Object(
	{
		turn: u32(1),
		first: Type.Boolean(),
		pendingInput: Type.Array(Json()),
		/** Where `pendingInput` came from. */
		kind: Type.Optional(HostInputKindSchema),
		/**
		 * First turn only: how many leading `pendingInput` messages are the run's prompt. The rest is steering the runtime
		 * polled at the start, which the agent loop commits as a second batch (kind `steer`). Absent when there is none.
		 */
		promptCount: Type.Optional(u32(0)),
		/** The run was cancelled: the host does not prepare a next turn. */
		aborted: Type.Optional(Type.Boolean()),
	},
	closed,
);
export const TurnBeginReply = Type.Object(
	{
		proceed: Type.Boolean(),
		messages: Type.Optional(Type.Array(Json())),
		stop: Type.Optional(Type.Object({ reason: Type.String() }, closed)),
	},
	closed,
);

/** Optional private drafts for the terminal that submitted the prompt. Kept out of messages and events. */
export const NextStepSchema = Type.Object(
	{
		label: Type.String({ minLength: 1, maxLength: 40 }),
		prompt: Type.String({ minLength: 1, maxLength: 240 }),
		reason: Type.String({ minLength: 1, maxLength: 140 }),
	},
	closed,
);
export const NextStepsSchema = Type.Array(NextStepSchema, { minItems: 3, maxItems: 3 });
export type NextStep = Static<typeof NextStepSchema>;

/**
 * Called after a turn's tool results are recorded (and after a turn cut by error or abort, with no results). The host
 * runs its turn-finish hook. `continue: false` ends the run after `turn_end`. `messages` are added to the next
 * request's input; `explicit` asks for one context-only turn once nothing else is queued.
 *
 * The runtime then sends `turn_end` (acknowledged) and, if the run goes on, calls `turn.poll`: the queue polls come
 * after the listeners saw `turn_end`, so steering a listener queued while handling it counts this turn. `steering` and
 * `followUps` here are for a host that drains its queues in the finish hook itself; they are read at the polls like
 * the `turn.poll` reply, and what a run ends without reading, including after a turn cut by error or abort, comes back
 * on the run's `agent_end` event as `unreadSteering` and `unreadFollowUps` (host-shaped messages, present only when
 * there are some), so the host puts them back in its queues.
 */
export const TurnFinishRequest = Type.Object(
	{ turn: u32(1), toolCallIds: Type.Array(Type.String()), nextSteps: Type.Optional(NextStepsSchema) },
	closed,
);
export const TurnFinishReply = Type.Object(
	{
		continue: Type.Boolean(),
		steering: Type.Optional(Type.Array(Json())),
		followUps: Type.Optional(Type.Array(Json())),
		messages: Type.Optional(Type.Array(Json())),
		explicit: Type.Optional(Type.Boolean()),
	},
	closed,
);

/**
 * Called once per turn after its `turn_end` was acknowledged, when the run goes on (not after a cut turn, a decision
 * to end, a cancel or a halted batch). It answers the queue polls of a host that owns the queues. `hasMore` says the
 * run continues anyway (tool results to answer, or messages the turn boundary added): then only steering is read.
 * Without it, an empty steering poll is followed by the follow-up poll. Host messages go first; the runtime's own
 * queues are read only when the host sent none.
 */
export const TurnPollRequest = Type.Object({ turn: u32(1), hasMore: Type.Boolean() }, closed);
export const TurnPollReply = Type.Object(
	{
		steering: Type.Optional(Type.Array(Json())),
		followUps: Type.Optional(Type.Array(Json())),
	},
	closed,
);
