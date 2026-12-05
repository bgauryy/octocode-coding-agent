import { Type, type Static } from "typebox";

const count = Type.Integer({ minimum: 0, maximum: 100000 });
const refs = Type.Array(Type.String({ maxLength: 64 }), { maxItems: 50 });

/**
 * What a session is doing from the user's side, derived by the host from its run, dialogs, running work, pending wakes
 * and held backlog items. `blocked`, `working`, `waiting`, `resuming` and `scheduled` are not final: the session is
 * running, or something will start it again without the user. `stopped`, `failed`, `done` and `idle` are terminal.
 * Every string is redacted and bounded by the host.
 */
const phaseWords = {
	/** The phase in the words a line shows (without a countdown), composed by the host; absent from an older host. */
	words: Type.Optional(Type.String({ maxLength: 400 })),
};

export const ApplicationPhaseSchema = Type.Union([
	Type.Object({ state: Type.Literal("blocked"), title: Type.String({ maxLength: 200 }), ...phaseWords }),
	Type.Object({
		state: Type.Literal("working"),
		activity: Type.Optional(Type.String({ maxLength: 200 })),
		...phaseWords,
	}),
	Type.Object({
		state: Type.Literal("waiting"),
		...phaseWords,
		agents: count,
		queued: count,
		bash: count,
		external: count,
		/** The agents and bash jobs behind the counts, as short names. */
		names: Type.Optional(
			Type.Object({
				agents: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 50 }),
				bash: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 50 }),
			}),
		),
	}),
	Type.Object({
		state: Type.Literal("resuming"),
		label: Type.Optional(Type.String({ maxLength: 200 })),
		...phaseWords,
	}),
	Type.Object({
		state: Type.Literal("scheduled"),
		...phaseWords,
		timers: Type.Integer({ minimum: 1, maximum: 100000 }),
		id: Type.String({ maxLength: 64 }),
		/** When the earliest timer that has a due time fires (ms since the epoch). */
		dueAt: Type.Optional(Type.Number()),
		/** What the earliest timer waits for: its note's first line or its condition. */
		label: Type.Optional(Type.String({ maxLength: 200 })),
	}),
	Type.Object({ state: Type.Literal("stopped"), open: refs, ...phaseWords }),
	Type.Object({
		state: Type.Literal("failed"),
		error: Type.String({ maxLength: 300 }),
		open: Type.Optional(refs),
		...phaseWords,
	}),
	Type.Object({ state: Type.Literal("done"), ...phaseWords }),
	Type.Object({ state: Type.Literal("idle"), ...phaseWords }),
]);
export type ApplicationPhase = Static<typeof ApplicationPhaseSchema>;

/** Nothing runs, nothing is due and nothing will start a turn: the job is over. */
export function isTerminalApplicationPhase(phase: ApplicationPhase): boolean {
	return phase.state === "stopped" || phase.state === "failed" || phase.state === "done" || phase.state === "idle";
}

/** No run is active but work or a wake will continue the job: indicators of progress stay on. */
export function isPendingApplicationPhase(phase: ApplicationPhase): boolean {
	return phase.state === "waiting" || phase.state === "resuming" || phase.state === "scheduled";
}

/**
 * How a settled run ended (`RunOutcome`): `completed`, `failed`, `aborted` (the user stopped it), or `truncated` (cut
 * off at the output limit). `errorMessage` says why a run failed or was cut off for good; `warning` is about a run that
 * still produced its result (a retry fallback, a held message not yet saved).
 */
const ApplicationRunOutcomeSchema = Type.Object({
	status: Type.Union([
		Type.Literal("completed"),
		Type.Literal("failed"),
		Type.Literal("aborted"),
		Type.Literal("truncated"),
	]),
	errorMessage: Type.Optional(Type.String({ maxLength: 1000 })),
	warning: Type.Optional(Type.String({ maxLength: 1000 })),
});

/** What the session is doing besides running: compacting, waiting for a retry, or a model request that sends nothing. */
const SessionStatusSchema = Type.Union([
	Type.Literal("idle"),
	Type.Literal("compacting"),
	Type.Literal("retrying"),
	Type.Literal("stalled"),
]);

/**
 * A running compaction: why it runs (asked for, the context reached its threshold, or a reply overflowed it) and, once
 * its summary streams, how long it has run and how many characters arrived (`compaction_progress`, at most once a
 * second).
 */
const SessionCompactionSchema = Type.Object({
	reason: Type.Union([Type.Literal("manual"), Type.Literal("threshold"), Type.Literal("overflow")]),
	elapsedMs: Type.Optional(Type.Number({ minimum: 0 })),
	receivedChars: Type.Optional(Type.Integer({ minimum: 0 })),
});

/**
 * Which retry the status is, for a client to word without reading `detail`: `attempt` (the next attempt of `max`, 0 when
 * unbounded, starts at `until`), `offline` (the outage row; `attempt` counts the failures), or `cooldown` (a request
 * waits out its provider's rate limit until `until`).
 */
const SessionRetrySchema = Type.Object({
	kind: Type.Union([Type.Literal("attempt"), Type.Literal("offline"), Type.Literal("cooldown")]),
	attempt: Type.Optional(Type.Integer({ minimum: 0 })),
	max: Type.Optional(Type.Integer({ minimum: 0 })),
	/** The retry's name as a row shows it (`Retrying (2/5)`); a client appends only its live countdown. */
	label: Type.Optional(Type.String()),
});

export const SessionStatusEventSchema = Type.Object({
	type: Type.Literal("session.status"),
	status: SessionStatusSchema,
	/** One line on why the status is not idle: how long the model has been quiet, or which retry comes. */
	detail: Type.Optional(Type.String()),
	/** When the status ends on its own (ms since the epoch): the start of a retry's attempt, for a countdown. */
	until: Type.Optional(Type.Number()),
	/** With `retrying`: which retry it is. */
	retry: Type.Optional(SessionRetrySchema),
	/** With `compacting`: the compaction's reason and progress. */
	compaction: Type.Optional(SessionCompactionSchema),
});

export const RunSettledEventSchema = Type.Object({
	type: Type.Literal("run.settled"),
	runId: Type.String(),
	aborted: Type.Boolean(),
	/** How the run ended beyond its messages; absent from an older host. */
	outcome: Type.Optional(ApplicationRunOutcomeSchema),
});

/** The snapshot's copy of the last `session.status`. */
export const sessionStatusSnapshotFields = {
	status: Type.Optional(SessionStatusSchema),
	statusDetail: Type.Optional(Type.String()),
	/** When `status` ends on its own (ms since the epoch): a retry's start. */
	statusUntil: Type.Optional(Type.Number()),
	/** With `status: "retrying"`: which retry it is. */
	statusRetry: Type.Optional(SessionRetrySchema),
	/** With `status: "compacting"`: the compaction's reason and progress. */
	statusCompaction: Type.Optional(SessionCompactionSchema),
};
