/**
 * The lifecycle events a hook can run on, as event topics (`hook.<Event>`). The list mirrors the hook catalog
 * (`hooks/catalog.ts`; a test holds them equal) because `events/` cannot import `hooks/`.
 */
export const HOOK_LIFECYCLE_EVENTS = [
	"PreToolUse",
	"PermissionRequest",
	"PostToolUse",
	"PostToolUseFailure",
	"PostToolBatch",
	"SessionStart",
	"SubagentStart",
	"SubagentStop",
	"Interrupt",
	"SessionEnd",
	"AgentOn",
	"AgentQueued",
	"AgentOff",
	"TaskCreated",
	"TaskCompleted",
	"BacklogChange",
	"MonitorAlert",
	"UserPromptSubmit",
	"PreCompact",
	"PostCompact",
	"Stop",
	"StopFailure",
	"Notification",
	"PathChanged",
	"PermissionDenied",
	"ConfigChange",
	"PreMessageSend",
	"PostMessageReceive",
] as const;

export type HookLifecycleEvent = (typeof HOOK_LIFECYCLE_EVENTS)[number];
export type HookLifecycleTopic = `hook.${HookLifecycleEvent}`;

/**
 * What the log keeps of one hook run: which run it is (`token`, per process), what the matcher saw, and the handler kinds
 * configured for the event. Never the hook's input, which can hold file text and secrets.
 */
export interface HookLifecyclePayload {
	token: number;
	names: string[];
	kinds: string[];
}

/** What a PathChanged hook receives besides the common fields: one held or related path changed under the session. */
export interface PathChangedPayload {
	path: string;
	/** `agent`: another agent's recorded edit; `outside`: the user or another process. */
	actor: "agent" | "outside";
	agent?: string;
	kind: "changed" | "created" | "removed";
	/** `held`: the path itself; `parent`: beside a held file; `import`: imported by or importing a held file. */
	relation: "held" | "parent" | "import";
	held_path: string;
	item?: string;
	/** The session's own command running when it changed, whose writes no parse names: the change may be its own. */
	during?: string;
}

export const hookTopic = (event: HookLifecycleEvent): HookLifecycleTopic => `hook.${event}`;

const LIFECYCLE_TOPICS: ReadonlySet<string> = new Set(HOOK_LIFECYCLE_EVENTS.map(hookTopic));

/** Whether a topic is a lifecycle run (`hook.PreToolUse`), as opposed to `hook.feedback`. */
export const isLifecycleTopic = (topic: string): topic is HookLifecycleTopic => LIFECYCLE_TOPICS.has(topic);
