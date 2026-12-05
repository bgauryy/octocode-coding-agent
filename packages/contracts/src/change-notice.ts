import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./schema.ts";

/**
 * The facts the TypeScript host puts to the Rust change-notice rule and its plan. The host watches the paths a session
 * holds (its reservations and the paths of the items it holds), names each change's writer from the edit log and
 * whether one of the session's own tools was writing, and sends the buffered changes with the rule's state. Rust
 * decides which changes are told, which wait out the per-file debounce and which are related only; the host renders the
 * lines and fires the hooks. The Rust mirror is `crates/octocode-core-contracts/src/change_notice.rs`; the fixtures in
 * `crates/octocode-core-contracts/fixtures/change-notice/` are written by `test/change-notice.test.ts`.
 */

const closed = { additionalProperties: false } as const;

export const CHANGE_KINDS = ["changed", "created", "removed"] as const;
export const ChangeKindSchema = StringEnum(CHANGE_KINDS);
export type ChangeKind = Static<typeof ChangeKindSchema>;

/** `held`: the path itself is held; `parent`: a file in the folder of a held file; `import`: a file a held file imports, or one importing it. */
export const CHANGE_RELATIONS = ["held", "parent", "import"] as const;
export const ChangeRelationSchema = StringEnum(CHANGE_RELATIONS);
export type ChangeRelation = Static<typeof ChangeRelationSchema>;

/** `agent`: another agent's recorded edit; `outside`: no agent recorded it (the user, an editor, git, another process). */
export const CHANGE_ACTORS = ["agent", "outside"] as const;
export const ChangeActorSchema = StringEnum(CHANGE_ACTORS);
export type ChangeActor = Static<typeof ChangeActorSchema>;

/** One change the host saw on disk. Paths are workspace-relative and `/`-separated. */
export const ChangeEventSchema = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		kind: ChangeKindSchema,
		atMs: Type.Integer({ minimum: 0 }),
		relation: ChangeRelationSchema,
		/** The held path the change relates to (the path itself for `held`). */
		heldPath: Type.String({ minLength: 1 }),
		/** The held item whose path it is, when it came from an item rather than a reservation. */
		item: Type.Optional(Type.String({ minLength: 1 })),
		/** The agent the edit log names as its writer; absent when none recorded it. */
		writer: Type.Optional(Type.String({ minLength: 1 })),
		/** One of this session's own writes (a writing tool, its `PathChanged` hook) was running when it happened. */
		ownInFlight: Type.Boolean(),
		/** The paths (a `/`-ended one: a folder) those running writes are known to change: only these are its own. */
		ownTargets: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		/** A running write whose targets are unknown (a command the parse cannot confine): a writer-less change is told, marked with it. */
		ownUnconfined: Type.Optional(Type.Boolean()),
		/** That command, shortened, for the notice. */
		ownCommand: Type.Optional(Type.String({ minLength: 1 })),
		/** The session's own `PathChanged` hook was running: a writer-less change is its own (the loop guard). */
		ownHook: Type.Optional(Type.Boolean()),
	},
	closed,
);
export type ChangeEvent = Static<typeof ChangeEventSchema>;

export const ChangeNoticeFactsSchema = Type.Object(
	{
		nowMs: Type.Integer({ minimum: 0 }),
		/** This session's agent name: a change it wrote is its own. */
		self: Type.String(),
		/** At most one notice per path in this window. */
		debounceMs: Type.Integer({ minimum: 0 }),
		/** Related entries listed by name; the rest are counted. */
		maxRelated: Type.Integer({ minimum: 0 }),
		events: Type.Array(ChangeEventSchema),
		/** When each path was last told (epoch ms): the state the previous plan returned. */
		lastNotified: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
		/** What this session waits on (active `landed` and `unlocked` waits): their changes stay quiet, the wait reports them. */
		waiting: Type.Object({ agents: Type.Array(Type.String()), paths: Type.Array(Type.String()) }, closed),
	},
	closed,
);
export type ChangeNoticeFacts = Static<typeof ChangeNoticeFactsSchema>;

/** One path to tell, every change to it in the flush coalesced. */
export const ChangeNoticeSchema = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		/** The newest change's kind. */
		kind: ChangeKindSchema,
		/** `agent` when any recorded writer is another agent, else `outside`. */
		actor: ChangeActorSchema,
		/** The other agents that wrote it, newest first. */
		agents: Type.Array(Type.String()),
		relation: ChangeRelationSchema,
		heldPath: Type.String({ minLength: 1 }),
		item: Type.Optional(Type.String({ minLength: 1 })),
		atMs: Type.Integer({ minimum: 0 }),
		/** Every change to it happened while the session's own unconfined command ran: that command (it may be its own). */
		during: Type.Optional(Type.String({ minLength: 1 })),
	},
	closed,
);
export type ChangeNotice = Static<typeof ChangeNoticeSchema>;

export const ChangeNoticePlanSchema = Type.Object(
	{
		/** Changes to held paths: one line. */
		notices: Type.Array(ChangeNoticeSchema),
		/** Changes in a parent folder or a direct import: one lower-priority line, at most `maxRelated` named. */
		related: Type.Array(ChangeNoticeSchema),
		/** Related paths past `maxRelated`. */
		moreRelated: Type.Integer({ minimum: 0 }),
		/** Changes inside a path's debounce window: the host sends them again at `dueMs`. */
		deferred: Type.Array(ChangeEventSchema),
		dueMs: Type.Optional(Type.Integer({ minimum: 0 })),
		/** The state for the next plan. */
		lastNotified: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
	},
	closed,
);
export type ChangeNoticePlan = Static<typeof ChangeNoticePlanSchema>;

export const isChangeNoticeFacts = (value: unknown): value is ChangeNoticeFacts =>
	Value.Check(ChangeNoticeFactsSchema, value);

/** The plan Rust returned, checked against the contract; throws on a plan that does not fit. */
export function parseChangeNoticePlan(value: unknown): ChangeNoticePlan {
	if (!Value.Check(ChangeNoticePlanSchema, value)) {
		const [first] = Value.Errors(ChangeNoticePlanSchema, value);
		throw new Error(
			`Change-notice plan does not fit its contract: ${first?.instancePath ?? ""} ${first?.message ?? ""}`,
		);
	}
	return value;
}
