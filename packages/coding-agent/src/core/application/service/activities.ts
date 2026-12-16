import { randomUUID } from "node:crypto";
import {
	APPLICATION_NOTICE_KIND,
	APPLICATION_NOTICE_REPEAT_MS,
	WARNINGS_ACTIVITY_ID,
	WARNINGS_ACTIVITY_KIND,
	type ApplicationActivity,
	type ApplicationHistory,
	type ApplicationNoticeLevel,
	type ApplicationNoticeTopic,
} from "@octocodeai/octocode-contracts";
import type { AgentSessionEvent } from "../../agent-session/types.ts";
import type { SessionEntry } from "../../session-manager.ts";
import type { ApplicationAssets } from "../assets.ts";
import { cloneDisplay } from "../normalize.ts";
import type { ApplicationStateStore } from "../state.ts";
import { ApplicationCollection } from "../collection.ts";
import { APPLICATION_EVENT_ROUTES, entryActivity, nativeActivity, type ActivityData } from "./activity-data.ts";

type ActivityPage = Pick<ApplicationHistory, "activities" | "activityBefore" | "hasMoreActivities">;
/** A user command that runs now, by its execution id. */
interface Shell {
	command: string;
	excludeFromContext: boolean;
}

/** Longest activity text sent inline; longer text goes behind a `full` asset and the text keeps its start. */
const ACTIVITY_TEXT_CHARS = 4000;
/** Longest serialized command and live tail a shell's activity data carries, so the data stays inline. */
const SHELL_COMMAND_JSON = 1200;
const SHELL_TAIL_JSON = 2000;

/** `text` cut to its start (or, with `tail`, its end) so that its JSON form fits `max` characters. */
function boundedJson(text: string, max: number, tail = false): string {
	let kept = tail ? text.slice(-max) : text.slice(0, max);
	while (kept && JSON.stringify(kept).length > max) {
		const cut = Math.ceil(kept.length / 2);
		kept = tail ? kept.slice(cut) : kept.slice(0, kept.length - cut);
	}
	return kept;
}

/**
 * What a user command's live output activity carries besides the output: the command, whether it stays out of the
 * model's context, and, once the output outgrew the inline text (which keeps its start), the output's end, so a view
 * can draw the command's running card with its latest lines.
 */
function shellData(shell: Shell, output: string): Record<string, unknown> {
	return {
		command: boundedJson(shell.command, SHELL_COMMAND_JSON),
		...(shell.excludeFromContext ? { excludeFromContext: true } : {}),
		...(output.length > ACTIVITY_TEXT_CHARS ? { tail: boundedJson(output, SHELL_TAIL_JSON, true) } : {}),
	};
}

/** Current-branch metadata and current-process notifications, retained independently of bounded views. */
export class ApplicationActivities {
	private readonly entries: ApplicationCollection<ApplicationActivity>;
	private get values(): ReadonlyMap<string, ApplicationActivity> {
		return this.entries.values;
	}
	private shellId = randomUUID();
	/** The user commands running now, by the execution id their `bash_execution_update` events carry. */
	private readonly shells = new Map<string, Shell>();
	/** When each notice (level and text) was last sent, so a repeat within `APPLICATION_NOTICE_REPEAT_MS` is not. */
	private readonly noticed = new Map<string, number>();
	private readonly assets: ApplicationAssets;
	constructor(assets: ApplicationAssets, state: ApplicationStateStore) {
		this.assets = assets;
		this.entries = new ApplicationCollection(
			() => state.getState().activities,
			(activities) => state.setState({ activities }),
		);
	}
	batch(work: () => void): void {
		this.entries.batch(work);
	}
	private put(
		input: ActivityData,
		identity: Pick<ApplicationActivity, "id" | "at" | "source" | "entryId">,
		slot?: string,
	): ApplicationActivity {
		const activity: ApplicationActivity = {
			...identity,
			kind: input.kind,
			text: input.text.slice(0, ACTIVITY_TEXT_CHARS),
			...(input.failed ? { outcome: "failed" as const } : {}),
		};
		if (input.data !== undefined) {
			const data = cloneDisplay(input.data);
			const json = JSON.stringify(data);
			if (json.length > ACTIVITY_TEXT_CHARS)
				activity.full = this.assets.put(json, "application/json", "utf8", undefined, slot);
			else activity.data = data;
		}
		if (input.text.length > ACTIVITY_TEXT_CHARS) {
			const text = this.assets.put(input.text, "text/plain", "utf8", undefined, activity.full ? undefined : slot);
			if (activity.full) activity.fullText = text;
			else activity.full = text;
		}
		this.entries.set(activity.id, activity);
		return cloneDisplay(activity);
	}
	entry(entry: SessionEntry): ApplicationActivity | undefined {
		const data = entryActivity(entry);
		if (!data) return undefined;
		return this.put(data, {
			id: `entry:${entry.id}`,
			entryId: entry.id,
			at: Date.parse(entry.timestamp) || 0,
			source: "session",
		});
	}
	project(event: AgentSessionEvent): ApplicationActivity | undefined {
		if (event.type === "message_end" && event.message.role === "bashExecution") {
			this.shellId = randomUUID();
		}
		if (!APPLICATION_EVENT_ROUTES[event.type].includes("activity")) return undefined;
		if (event.type === "entry_appended") return this.entry(event.entry);
		if (event.type === "bash_execution_update") {
			const id = `bash:${event.id ?? this.shellId}`;
			const shell = event.id === undefined ? undefined : this.shells.get(event.id);
			const previous = this.values.get(id);
			// Past the preview, the delta goes onto the stored output: rewriting it per delta made long output quadratic.
			const appended = previous?.full && this.assets.append(id, event.delta);
			if (appended) {
				const output = shell ? (this.assets.get(appended.id)?.data ?? "") : "";
				const activity = { ...previous, full: appended, ...(shell ? { data: shellData(shell, output) } : {}) };
				this.entries.set(id, activity);
				return cloneDisplay(activity);
			}
			const text =
				(previous?.full ? (this.assets.get(previous.full.id)?.data ?? "") : (previous?.text ?? "")) + event.delta;
			const activity = this.put(
				{ kind: event.type, text, ...(shell ? { data: shellData(shell, text) } : {}) },
				{ id, at: this.values.get(id)?.at ?? Date.now(), source: "live" },
				id,
			);
			return activity;
		}
		const data = nativeActivity(event);
		return data ? this.put(data, { id: `activity:${randomUUID()}`, at: Date.now(), source: "live" }) : undefined;
	}
	/** A user command starts under execution id `id`: its live output activities name it until `shellEnded`. */
	shellStarted(id: string, command: string, excludeFromContext: boolean): void {
		this.shells.set(id, { command, excludeFromContext });
	}
	/**
	 * User command `id` ended, with `result` when it produced one: its live output, when there is any, says so (`ended`,
	 * the exit code, a cancel), so a view stops counting its time; the recorded result waits for a streaming run's end.
	 */
	shellEnded(
		id: string,
		result?: { exitCode: number | undefined; cancelled: boolean },
	): ApplicationActivity | undefined {
		const known = this.shells.delete(id);
		const key = `bash:${id}`;
		const previous = this.values.get(key);
		if (!known || !previous?.data || typeof previous.data !== "object") return undefined;
		const activity: ApplicationActivity = {
			...previous,
			data: {
				...(previous.data as Record<string, unknown>),
				ended: true,
				...(result?.exitCode === undefined ? {} : { exitCode: result.exitCode }),
				...(result?.cancelled ? { cancelled: true } : {}),
			},
		};
		this.entries.set(key, activity);
		return cloneDisplay(activity);
	}
	/** A notice the session's UI showed, as a live activity; undefined when the same notice was sent just before. */
	notice(
		text: string,
		level: ApplicationNoticeLevel,
		now = Date.now(),
		topic?: ApplicationNoticeTopic,
	): ApplicationActivity | undefined {
		const key = `${level}\n${topic ?? ""}\n${text}`;
		const last = this.noticed.get(key);
		if (last !== undefined && now - last < APPLICATION_NOTICE_REPEAT_MS) return undefined;
		for (const [seen, at] of this.noticed) if (now - at >= APPLICATION_NOTICE_REPEAT_MS) this.noticed.delete(seen);
		this.noticed.set(key, now);
		return this.put(
			{
				kind: APPLICATION_NOTICE_KIND,
				text,
				data: topic ? { level, topic } : { level },
				...(level === "error" ? { failed: true } : {}),
			},
			{ id: `notice:${randomUUID()}`, at: now, source: "live" },
		);
	}
	/** The one live activity that says the warnings list moved to `revision`; each call replaces the last. */
	warningsChanged(revision: number, now = Date.now()): ApplicationActivity {
		return this.put(
			{ kind: WARNINGS_ACTIVITY_KIND, text: "Warnings changed", data: { revision } },
			{ id: WARNINGS_ACTIVITY_ID, at: now, source: "live" },
		);
	}
	private page(activities: ApplicationActivity[], end: number): ActivityPage {
		return cloneDisplay({ activities, activityBefore: activities[0]?.id, hasMoreActivities: end > activities.length });
	}
	window(): ActivityPage {
		const activities = [...this.values.values()].slice(-50);
		while (activities.length > 1 && JSON.stringify(activities).length > 32768) activities.shift();
		return this.page(activities, this.values.size);
	}
	history(options: { activityBefore?: string; limit?: number }): ActivityPage {
		const all = [...this.values.values()];
		const end =
			options.activityBefore === undefined ? all.length : all.findIndex((item) => item.id === options.activityBefore);
		if (end < 0) throw new Error("Activity cursor is not in this session");
		return this.page(all.slice(Math.max(0, end - Math.max(1, Math.min(100, options.limit ?? 50))), end), end);
	}
	clear(): void {
		this.entries.clear();
		this.noticed.clear();
	}
}
