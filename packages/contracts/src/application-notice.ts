/**
 * The `kind` of a live activity (`ApplicationActivity`, `source: "live"`) that repeats a notice the session's UI showed
 * (`ui.notify`): its `text` is the notice, its `data` is `ApplicationNoticeData`, and an `error` notice has
 * `outcome: "failed"`. It is not saved with the session. A client may show it as a transient toast; the host sends an
 * identical notice at most once within `APPLICATION_NOTICE_REPEAT_MS`.
 */
export const APPLICATION_NOTICE_KIND = "notice";
export const APPLICATION_NOTICE_REPEAT_MS = 10_000;

export type ApplicationNoticeLevel = "info" | "warning" | "error";

/** The topic of the notice that says a model request went quiet (`model_stall`, once per request). */
export const APPLICATION_NOTICE_MODEL_STALL = "model_stall";

/** What a notice is about, when a client treats it apart from the rest. A client that draws the quiet itself (the terminal's working row) skips it. */
export type ApplicationNoticeTopic = typeof APPLICATION_NOTICE_MODEL_STALL;

export interface ApplicationNoticeData {
	level: ApplicationNoticeLevel;
	/** Absent on an ordinary notice. */
	topic?: ApplicationNoticeTopic;
}

/** The notice an activity repeats, or undefined for any other activity. */
export function applicationNotice(activity: {
	kind: string;
	text: string;
	data?: unknown;
}): { text: string; level: ApplicationNoticeLevel; topic?: ApplicationNoticeTopic } | undefined {
	if (activity.kind !== APPLICATION_NOTICE_KIND) return undefined;
	const data =
		typeof activity.data === "object" && activity.data !== null
			? (activity.data as { level?: unknown; topic?: unknown })
			: {};
	const level = data.level === "warning" || data.level === "error" ? data.level : "info";
	return data.topic === APPLICATION_NOTICE_MODEL_STALL
		? { text: activity.text, level, topic: data.topic }
		: { text: activity.text, level };
}
