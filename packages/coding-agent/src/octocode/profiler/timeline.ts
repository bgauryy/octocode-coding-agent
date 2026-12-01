import type { ProfileEvent, ProfileMessage, ProfileTimeline } from "@octocodeai/octocode-contracts/profiler";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import type { Traffic } from "@octocodeai/octocode-contracts/team";
import type { EndpointDirectory } from "../team/endpoint.ts";
import { profileMessages } from "./messages.ts";
import { num, str, type Entry, type Prepared } from "./entries.ts";
import { LaneWaits, requestPhases, stallEvent, toolTiming } from "./latency.ts";
import { SUMMARY_METHOD_DETAILS, summaryMethodMs, summaryMethodOf } from "../shared/summary-method.ts";

/** A gap between a lane's events longer than this is an `idle` span. */
const IDLE_GAP_MS = 60_000;
/** Events returned per call; `hasMore` says the rest follows with `since` set to `until`. */
const MAX_EVENTS = 2000;
/** The `label` of a `wait` span that is a permission ask waiting for the user. */
export const PERMISSION_WAIT_LABEL = "permission";

/** One agent as the timeline reads it: its team row facts and its parsed transcript when it has one. */
export interface Lane {
	id: string;
	parentId?: string;
	/** When it joined the team (epoch ms) and, once its run ended, when and how. */
	joinedAt?: number;
	endedAt?: number;
	outcome?: string;
	prepared?: Prepared;
}

const entryAt = (entry: Entry): number => {
	const at = Date.parse(String(entry.timestamp));
	return Number.isFinite(at) ? at : 0;
};

function contentChars(value: unknown, depth = 0): number {
	if (typeof value === "string") return value.length;
	if (value === null || value === undefined) return 0;
	if (typeof value === "number" || typeof value === "boolean") return String(value).length;
	if (Array.isArray(value)) {
		let sum = 2 + Math.max(0, value.length - 1);
		for (const item of value) sum += contentChars(item, depth + 1);
		return sum;
	}
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (typeof record.type === "string" && depth <= 1) {
			if (typeof record.text === "string") return record.text.length + 20;
			if (typeof record.thinking === "string") return record.thinking.length + 24;
			if (typeof record.data === "string") return record.data.length + 24;
			if (record.arguments !== undefined) return contentChars(record.arguments, depth + 1) + 32;
		}
		if (depth >= 4) return 16;
		let sum = 2;
		for (const [key, entry] of Object.entries(record)) {
			if (entry !== undefined) sum += key.length + 4 + contentChars(entry, depth + 1);
		}
		return sum;
	}
	return 0;
}

const sizeOf = (value: unknown): number => Math.ceil(contentChars(value) / 4);

const cachedTranscriptEvents = new WeakMap<Prepared, Map<string, ProfileEvent[]>>();

/**
 * Events a transcript holds: requests, tool calls (their execution), interrupts, steers, notices, compactions,
 * permission asks, event-loop stalls, and the waits from a prompt to its first request and from a failure to its retry.
 */
function transcriptEvents(agentId: string, prepared: Prepared): ProfileEvent[] {
	let byAgent = cachedTranscriptEvents.get(prepared);
	const cached = byAgent?.get(agentId);
	if (cached) return cached;
	const events: ProfileEvent[] = [];
	const requestIndex = new Map(prepared.requests.map((position, index) => [position, index]));
	const waits = new LaneWaits(agentId);
	prepared.entries.forEach((entry, position) => {
		const id = (kind: string) => `${agentId}:${kind}:${entry.id}`;
		const at = entryAt(entry);
		const message = asRecord(entry.message);
		const stall = stallEvent(agentId, entry, position);
		if (entry.type === "message" && message.role === "assistant") {
			const duration = num(message.durationMs);
			const stop = str(message.stopReason, "");
			events.push(...waits.requested(at - duration));
			if (stop === "error") waits.failedAt(at, position);
			const index = requestIndex.get(position);
			if (index === undefined) return;
			const usage = asRecord(message.usage);
			const phases = requestPhases(message);
			events.push({
				id: id("request"),
				agentId,
				kind: "request",
				at: at - duration,
				...(duration ? { durationMs: duration } : {}),
				label: str(message.model, "request"),
				outcome: stop === "error" ? "error" : stop === "aborted" ? "aborted" : "ok",
				tokens: num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite),
				...(phases ? { phases } : {}),
				ref: { request: index, entry: position },
			});
		} else if (entry.type === "message" && message.role === "toolResult") {
			const duration = num(message.durationMs);
			const timing = toolTiming(message, at);
			events.push({
				id: id("tool"),
				agentId,
				kind: "tool",
				at: timing.at,
				...(duration ? { durationMs: duration } : {}),
				label: str(message.toolName, "tool").slice(0, 60),
				outcome: message.isError === true ? "error" : "ok",
				tokens: sizeOf(message.content),
				...(timing.phases ? { phases: timing.phases } : {}),
				...(timing.early ? { early: true } : {}),
				ref: { entry: position },
			});
		} else if (entry.type === "message" && message.role === "user") {
			const origin = str(entry.origin ?? message.origin, "typed");
			if (origin !== "steer" && origin !== "follow-up") waits.prompted(num(message.timestamp) || at, position);
			if (origin === "steer" || origin === "follow-up")
				events.push({
					id: id("steer"),
					agentId,
					kind: "steer",
					at,
					label: origin,
					peer: "user",
					ref: { entry: position },
				});
		} else if (entry.type === "custom_message") {
			events.push({
				id: id("notice"),
				agentId,
				kind: "notice",
				at,
				label: str(entry.customType, "notice").slice(0, 60),
				ref: { entry: position },
			});
		} else if (entry.type === "compaction") {
			// The entry is saved when the summary is done: with its recorded duration it becomes the span it held the turn.
			const ms = summaryMethodMs(entry.details);
			const method = summaryMethodOf(entry.details);
			const early = asRecord(asRecord(entry.details)[SUMMARY_METHOD_DETAILS]).early !== undefined;
			events.push({
				id: id("compaction"),
				agentId,
				kind: "compaction",
				at: ms === undefined ? at : at - ms,
				...(ms === undefined ? {} : { durationMs: ms }),
				label: method ? `compaction (${method}${early ? ", early" : ""})` : "compaction",
				tokens: sizeOf(entry.summary),
				ref: { entry: position },
			});
		} else if (entry.type === "custom" && entry.customType === "octocode-interrupt") {
			const data = asRecord(entry.data);
			const reason =
				typeof data.reason === "string" && /^[a-z][a-z_-]{0,23}$/.test(data.reason) ? `: ${data.reason}` : "";
			events.push({
				id: id("interrupt"),
				agentId,
				kind: "interrupt",
				at: num(data.at) || at,
				label: `interrupt${reason}`,
				outcome: "aborted",
				ref: { entry: position },
			});
		} else if (stall) {
			events.push(stall);
		} else if (entry.type === "custom" && entry.customType === "octocode-permission") {
			const data = asRecord(entry.data);
			events.push({
				id: id("permission"),
				agentId,
				kind: "permission",
				at: num(data.at) || at,
				label: `permission: ${str(data.action, "ask").slice(0, 30)}`,
				ref: { entry: position },
			});
			// The ask's dialog was open from `askedAt` until the entry was written at the decision.
			const waited = num(data.at) - num(data.askedAt);
			if (num(data.askedAt) > 0 && waited > 0)
				events.push({
					id: id("wait:permission"),
					agentId,
					kind: "wait",
					at: num(data.askedAt),
					durationMs: waited,
					label: PERMISSION_WAIT_LABEL,
					ref: { entry: position },
				});
		}
	});
	if (!byAgent) {
		byAgent = new Map();
		cachedTranscriptEvents.set(prepared, byAgent);
	}
	byAgent.set(agentId, events);
	return events;
}

/** `idle` spans: where nothing ran in a lane for longer than `IDLE_GAP_MS` (the lane's furthest end so far counts). */
function idleSpans(agentId: string, events: ProfileEvent[]): ProfileEvent[] {
	const spans: ProfileEvent[] = [];
	let reach = 0;
	for (const event of [...events].sort((a, b) => a.at - b.at)) {
		if (event.kind === "wait" || event.kind === "idle" || event.kind === "stall") continue;
		if (reach && event.at - reach > IDLE_GAP_MS)
			spans.push({
				id: `${agentId}:idle:${reach}`,
				agentId,
				kind: "idle",
				at: reach,
				durationMs: event.at - reach,
				label: "idle",
			});
		reach = Math.max(reach, event.at + (event.durationMs ?? 0));
	}
	return spans;
}

/** Message events on both lanes (`sent` and `received`) and `wait` spans of a sender that waits for a reply. */
function messageEvents(messages: readonly ProfileMessage[], lanes: ReadonlySet<string>, now: number): ProfileEvent[] {
	const events: ProfileEvent[] = [];
	for (const message of messages) {
		const outcome = message.state === "dead-lettered" ? ("error" as const) : undefined;
		for (const peer of message.to) {
			const ref = { message: message.id };
			if (lanes.has(message.from))
				events.push({
					id: `${message.from}:message:${message.id}:${peer}:sent`,
					agentId: message.from,
					kind: "message",
					at: message.at,
					label: `message to ${peer}`,
					peer,
					direction: "sent",
					...(outcome ? { outcome } : {}),
					ref,
				});
			if (lanes.has(peer))
				events.push({
					id: `${peer}:message:${message.id}:received`,
					agentId: peer,
					kind: "message",
					at: message.at,
					label: `message from ${message.from}`,
					peer: message.from,
					direction: "received",
					...(outcome ? { outcome } : {}),
					ref,
				});
		}
		const waiting = message.state === "awaiting reply" || message.answeredMs !== undefined;
		if (waiting && lanes.has(message.from))
			events.push({
				id: `${message.from}:wait:${message.id}`,
				agentId: message.from,
				kind: "wait",
				at: message.at,
				durationMs: message.answeredMs ?? Math.max(0, now - message.at),
				label: "reply wait",
				peer: message.to[0],
				ref: { message: message.id },
			});
	}
	return events;
}

export interface TimelineInput {
	sessionId: string;
	lanes: Lane[];
	traffic: readonly Traffic[];
	/** How message endpoints resolve (role, worktree, tmux pane); absent: messages carry none. */
	endpoints?: EndpointDirectory;
	now: number;
}

/** Everything on the timeline, oldest first: transcript events, lifecycle, messages, waits and idle gaps. */
export function allEvents(input: TimelineInput): { events: ProfileEvent[]; messages: ProfileMessage[] } {
	const ids = new Set(input.lanes.map((lane) => lane.id));
	const messages = profileMessages(input.traffic, { lanes: input.lanes, endpoints: input.endpoints });
	const events: ProfileEvent[] = [];
	for (const lane of input.lanes) {
		const own = lane.prepared ? transcriptEvents(lane.id, lane.prepared) : [];
		if (lane.joinedAt && lane.parentId)
			own.push({
				id: `${lane.id}:spawn`,
				agentId: lane.id,
				kind: "spawn",
				at: lane.joinedAt,
				label: "spawned",
				peer: lane.parentId,
			});
		if (lane.endedAt && lane.outcome)
			own.push({
				id: `${lane.id}:exit`,
				agentId: lane.id,
				kind: "exit",
				at: lane.endedAt,
				label: lane.outcome,
				outcome: lane.outcome === "done" ? "ok" : "error",
			});
		events.push(...own, ...idleSpans(lane.id, own));
	}
	events.push(
		...messageEvents(
			messages.filter((message) => !message.internal),
			ids,
			input.now,
		),
	);
	return { events: events.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)), messages };
}

/** `GET <profiler>/timeline?since=`: events after `since`, at most `MAX_EVENTS`. */
export function deriveTimeline(input: TimelineInput, since = 0): ProfileTimeline {
	const { events, messages } = allEvents(input);
	const fresh = events.filter((event) => event.at > since);
	const page = fresh.slice(0, MAX_EVENTS);
	return {
		sessionId: input.sessionId,
		events: page,
		messages: messages.filter((message) => message.at > since),
		until: page.at(-1)?.at ?? since,
		hasMore: fresh.length > page.length,
	};
}
