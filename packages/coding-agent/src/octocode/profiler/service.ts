import { sharedClock } from "@octocodeai/octocode-common/clock";
import type {
	ProfileAgent,
	ProfileAgents,
	ProfileInsights,
	ProfileMessage,
	ProfileMessages,
	ProfileRequests,
	ProfileTimeline,
	ProfileTranscript,
	ProfileUpdate,
} from "@octocodeai/octocode-contracts/profiler";
import type { FeedCursor, Traffic } from "@octocodeai/octocode-contracts/team";
import type { ModelPriceSource } from "../../core/cache-stats.ts";
import type { EndpointDirectory } from "../team/endpoint.ts";
import { deriveInsights } from "./insights.ts";
import type { SilenceEpisode } from "./silences.ts";
import { allEvents, deriveTimeline, type Lane } from "./timeline.ts";
import { profileMessages } from "./messages.ts";
import { sessionIdOf } from "./notices.ts";
import { readTranscript } from "./transcript-read.ts";
import { toChromeTrace, type ChromeTrace } from "./trace.ts";
import { agentRow, deriveRequests, type ProfilerMember } from "./derive.ts";
import { withContext, type AgentContext } from "./context.ts";
import type { Prepared } from "./entries.ts";
import { parseIdOf, TranscriptCache } from "./transcript-cache.ts";
import { reportToStderr } from "@octocodeai/octocode-common/stderr";

/** What a server needs from the profiler; both /web servers (and the daemon, through the attach protocol) use it. */
export interface ProfilerPort {
	agents(): ProfileAgents;
	/** The agent's requests after `after`; undefined for an id that is not one of this session's agents. */
	requests(agentId: string, after?: number, detail?: boolean): ProfileRequests | undefined;
	/** Calls `listener` when a listed agent finishes a request; returns the way to stop. */
	subscribe(listener: (update: ProfileUpdate) => void): () => void;
	timeline(since?: number): ProfileTimeline;
	insights(): ProfileInsights;
	trace(): ChromeTrace;
	/** A page of this session's team messages older than `before` whatever their age (`timeline` holds only the recent ones); the first page adds the internal notices. */
	messages(limit: number, before?: FeedCursor): ProfileMessages;
	/** The transcript entries around `entry` of a listed agent, in its session `sessionId` when given; undefined for an agent that is not listed or a session without a transcript. */
	transcript(agentId: string, entry: number, sessionId?: string): ProfileTranscript | undefined;
}

export type { ProfilerMember };

/** Where the profiler reads from: the session's own agent and descendants, as the workspace snapshot lists them. */
export interface ProfilerSource {
	sessionId: string;
	/** The coordinator's team row, with the model and status it reports. */
	self(): ProfilerMember | undefined;
	coordinatorFile(): string | undefined;
	members(): ProfilerMember[];
	/** The team's messages that involve this session or its agents. */
	traffic(): Traffic[];
	/** `limit` messages older than `before` that involve the session, newest first (`workspace/team-history.ts`); absent: `traffic` is all there is. */
	history?(limit: number, before?: FeedCursor): { traffic: Traffic[]; next?: FeedCursor };
	/** The transcript file of session `sessionId`, which an agent that was resumed or compacted may have besides its current one. */
	sessionTranscript?(sessionId: string): string | undefined;
	/** Who message senders and recipients are (role, worktree, tmux pane); absent: messages carry no endpoints. */
	endpoints?(): EndpointDirectory;
	/** The transcript of a listed agent: the session file its team row resolves to; undefined when none can be read. */
	transcript(agentId: string): string | undefined;
	/**
	 * The context window an agent compacts against for a model (the working budget, not the catalog capacity).
	 * Absent for stored sources: their agents list without a window.
	 */
	contextWindowOf?(provider: string, model: string): number | undefined;
	/** Prices a full cache miss as the session scan does; absent (stored sources): a full miss is priced at a zero read rate. */
	models?: ModelPriceSource;
	/** The silence episodes (lifecycle events) of the agents `agentIds` names; absent: none are recorded. */
	silences?(agentIds: string[]): SilenceEpisode[];
	/** Whether the session behind the source has closed; a failing check then ends live updates without a report. */
	closed?(): boolean;
}

/** How often a subscribed profiler checks the transcripts of its agents (a stat each, reading only what was appended). */
const POLL_MS = 1000;
/** Live frames sent per agent and check; older unseen requests stay available through the route. */
const MAX_FRAMES = 5;
/** Hard ceiling on deduplication sets/maps across long-running live sessions. */
const MAX_KNOWN = 4_096;

/** Fast scalar fingerprint of every `ProfilerMember` field that affects derived rows or breakdowns. */
const memberKey = (base: ProfilerMember): string =>
	`${base.id}\0${base.role}\0${base.status}\0${base.parentId ?? ""}\0${base.model ?? ""}\0${base.provider ?? ""}\0${base.goal ?? ""}\0${base.outcome ?? ""}\0${base.joinedAt ?? ""}\0${base.updatedAt ?? ""}\0${base.waiting ?? ""}\0${base.activity ?? ""}`;

/** The analysis of one session: agents, requests, timeline, insights and trace over the same transcripts and traffic. */
export function createProfiler(
	source: ProfilerSource,
	cache = new TranscriptCache(undefined, source.models),
): ProfilerPort & { close(): void } {
	const listeners = new Set<(update: ProfileUpdate) => void>();
	let timer: (() => void) | undefined;
	const seen = new Map<string, number>();
	const knownEvents = new Set<string>();
	const knownMessages = new Map<number, string>();
	const shown = new Map<string, string>();
	const breakdowns: AgentContext["cache"] = new Map();
	let primed = false;

	const isActiveMember = (base: ProfilerMember): boolean =>
		!base.outcome && (base.role === "main" || base.status === "working");

	const listed = (): Array<{ base: ProfilerMember; prepared: Prepared | undefined }> => {
		const self = source.self();
		const file = source.coordinatorFile();
		const rows = self
			? [{ base: self, prepared: file ? cache.load(file, { active: isActiveMember(self) }) : undefined }]
			: [];
		for (const base of source.members()) {
			const path = source.transcript(base.id);
			rows.push({ base, prepared: path ? cache.load(path, { active: isActiveMember(base) }) : undefined });
		}
		return rows;
	};
	const rowOf = (base: ProfilerMember, prepared: Prepared | undefined, traffic: Traffic[], now: number): ProfileAgent =>
		withContext(agentRow(base, prepared), {
			member: base,
			prepared,
			traffic,
			now,
			contextWindowOf: source.contextWindowOf?.bind(source),
			cache: breakdowns,
		});
	const lanes = (rows: ReturnType<typeof listed>): Lane[] =>
		rows.map(({ base, prepared }) => ({
			id: base.id,
			...(base.parentId ? { parentId: base.parentId } : {}),
			...(base.joinedAt ? { joinedAt: base.joinedAt } : {}),
			...(base.outcome ? { endedAt: base.updatedAt, outcome: base.outcome } : {}),
			prepared,
		}));
	const timelineInput = () => ({
		sessionId: source.sessionId,
		lanes: lanes(listed()),
		traffic: source.traffic(),
		endpoints: source.endpoints?.(),
		now: Date.now(),
	});

	/** What a check derives its frames from: each listed member's row and parsed transcript, and the traffic states. */
	const inputsOf = (rows: ReturnType<typeof listed>, traffic: Traffic[]): string =>
		[
			...rows.map(({ base, prepared }) => `${memberKey(base)}#${prepared ? parseIdOf(prepared) : 0}`),
			...traffic.map(
				(message) =>
					`${message.id}:${message.state}:${message.deliveredAt ?? ""}:${message.dropped?.length ?? 0}:${(message.deliveries ?? []).map((each) => each.state).join("/")}`,
			),
		].join("\n");
	/** The inputs of the last check that derived frames: an equal check would derive none. */
	let derivedFrom: string | undefined;

	const frames = (): ProfileUpdate[] => {
		const rows = listed();
		const traffic = source.traffic();
		// Rows, events and messages are derived from these alone (never from the clock), so unchanged inputs give no frame.
		const inputs = inputsOf(rows, traffic);
		if (inputs === derivedFrom) return [];
		const now = Date.now();
		const { events, messages } = allEvents({
			sessionId: source.sessionId,
			lanes: lanes(rows),
			traffic,
			endpoints: source.endpoints?.(),
			now,
		});
		const freshEvents = events.filter((event) => !knownEvents.has(event.id));
		const freshMessages = messages.filter((message) => knownMessages.get(message.id) !== message.state);
		const currentEventIds = new Set(events.map((event) => event.id));
		for (const id of knownEvents) {
			if (!currentEventIds.has(id)) knownEvents.delete(id);
		}
		for (const event of freshEvents) knownEvents.add(event.id);
		while (knownEvents.size > MAX_KNOWN) {
			const oldest = knownEvents.values().next().value;
			if (oldest === undefined) break;
			knownEvents.delete(oldest);
		}
		const currentMessageIds = new Set(messages.map((message) => message.id));
		for (const id of knownMessages.keys()) {
			if (!currentMessageIds.has(id)) knownMessages.delete(id);
		}
		for (const message of freshMessages) knownMessages.set(message.id, message.state);
		while (knownMessages.size > MAX_KNOWN) {
			const oldest = knownMessages.keys().next().value;
			if (oldest === undefined) break;
			knownMessages.delete(oldest);
		}
		const listedIds = new Set(rows.map(({ base }) => base.id));
		for (const id of seen.keys()) if (!listedIds.has(id)) seen.delete(id);
		for (const id of shown.keys()) if (!listedIds.has(id)) shown.delete(id);
		for (const id of breakdowns.keys()) if (!listedIds.has(id)) breakdowns.delete(id);
		const updates: ProfileUpdate[] = [];
		for (const { base, prepared } of rows) {
			const count = prepared?.requests.length ?? 0;
			const before = seen.get(base.id);
			seen.set(base.id, count);
			const from = before ?? (primed ? 0 : count);
			const mine = freshEvents.filter((event) => event.agentId === base.id && event.kind !== "request");
			const sent: ProfileMessage[] = freshMessages.filter(
				(message) =>
					message.from === base.id || (!rows.some((r) => r.base.id === message.from) && message.to[0] === base.id),
			);
			const agent = rowOf(base, prepared, traffic, now);
			// Status, activity and context change without a new request: they get a frame of their own.
			const state = JSON.stringify(agent);
			const moved = shown.get(base.id) !== state;
			shown.set(base.id, state);
			if (!prepared || (count <= from && !mine.length && !sent.length)) {
				if (moved && primed) updates.push({ agent });
				continue;
			}
			const requests = deriveRequests(prepared.entries, {
				agentId: base.id,
				after: Math.max(from, count - MAX_FRAMES) - 1,
				limit: MAX_FRAMES,
				prepared,
			}).filter((r) => r.index >= from);
			if (!requests.length)
				updates.push({ agent, ...(mine.length ? { events: mine } : {}), ...(sent.length ? { messages: sent } : {}) });
			requests.forEach((request, i) => {
				const last = i === requests.length - 1;
				updates.push({
					agent,
					request,
					...(last && mine.length ? { events: mine } : {}),
					...(last && sent.length ? { messages: sent } : {}),
				});
			});
		}
		// Only a check that completed: one that failed is derived again from the same inputs.
		derivedFrom = inputs;
		return updates;
	};

	let failing = false;
	const tick = () => {
		try {
			const updates = frames();
			if (primed) for (const update of updates) for (const listener of listeners) listener(update);
			primed = true;
			failing = false;
		} catch (error) {
			// A closed session ends the poll; the server that subscribed is closing too. Any other failure is reported once
			// per run of failures and the next check tries again, so one bad read does not end live updates for good.
			if (source.closed?.()) return stop();
			if (!failing) reportToStderr("Profiler: checking the agents failed; retrying every second.", error);
			failing = true;
		}
	};
	const stop = () => {
		timer?.();
		timer = undefined;
	};

	return {
		agents: () => {
			const generatedAt = Date.now();
			const traffic = source.traffic();
			const rows = listed();
			const listedIds = new Set(rows.map(({ base }) => base.id));
			for (const id of breakdowns.keys()) if (!listedIds.has(id)) breakdowns.delete(id);
			const agents = rows.map(({ base, prepared }) => rowOf(base, prepared, traffic, generatedAt));
			const starts = agents.flatMap((agent) => (agent.startedAt ? [agent.startedAt] : []));
			return {
				sessionId: source.sessionId,
				agents,
				startedAt: starts.length ? Math.min(...starts) : generatedAt,
				generatedAt,
			};
		},
		requests: (agentId, after, detail) => {
			const self = source.self();
			const base = self?.id === agentId ? self : source.members().find((member) => member.id === agentId);
			if (!base) return undefined;
			const file = self?.id === agentId ? source.coordinatorFile() : source.transcript(agentId);
			const prepared = file ? cache.load(file, { active: isActiveMember(base) }) : undefined;
			if (!prepared) return { agentId, requests: [], hasMore: false };
			const requests = deriveRequests(prepared.entries, { agentId, after, detail, prepared });
			const next = (requests.at(-1)?.index ?? after ?? -1) + 1;
			return { agentId, requests, hasMore: next < prepared.requests.length };
		},
		timeline: (since) => deriveTimeline(timelineInput(), since),
		messages: (limit, before) => {
			const page = source.history ? source.history(limit, before) : { traffic: before ? [] : source.traffic() };
			const context = { lanes: lanes(listed()), ...(source.endpoints ? { endpoints: source.endpoints() } : {}) };
			// Notices come from the transcripts, which no cursor pages: the first page carries all of them.
			const messages = profileMessages(page.traffic, context).filter((message) => !before || !message.internal);
			return { messages, ...(page.next ? { next: page.next } : {}) };
		},
		transcript: (agentId, entry, sessionId) => {
			const self = source.self();
			const base = self?.id === agentId ? self : source.members().find((member) => member.id === agentId);
			if (!base) return undefined;
			const file = self?.id === agentId ? source.coordinatorFile() : source.transcript(agentId);
			const current = file ? cache.load(file, { active: isActiveMember(base) }) : undefined;
			if (!sessionId || (current && sessionIdOf(current) === sessionId))
				return current ? readTranscript(agentId, current, entry) : { agentId, entry, entries: [] };
			// Entry indexes are per session file: another session's file, or nothing, never the current file's entries.
			const other = source.sessionTranscript?.(sessionId);
			const prepared = other ? cache.load(other, { active: false }) : undefined;
			return prepared && sessionIdOf(prepared) === sessionId ? readTranscript(agentId, prepared, entry) : undefined;
		},
		insights: () => {
			const input = timelineInput();
			const { events, messages } = allEvents(input);
			return deriveInsights({
				sessionId: input.sessionId,
				lanes: input.lanes,
				events,
				messages,
				silences: source.silences?.(listed().map(({ base }) => base.id)) ?? [],
				now: input.now,
			});
		},
		trace: () => {
			const input = timelineInput();
			const { events, messages } = allEvents(input);
			return toChromeTrace(
				input.lanes.map((lane) => lane.id),
				events,
				messages,
			);
		},
		subscribe: (listener) => {
			listeners.add(listener);
			if (!timer) {
				seen.clear();
				shown.clear();
				knownEvents.clear();
				knownMessages.clear();
				breakdowns.clear();
				derivedFrom = undefined;
				primed = false;
				tick();
				timer ??= sharedClock.subscribe(() => tick(), { everyMs: POLL_MS });
			}
			return () => {
				listeners.delete(listener);
				if (!listeners.size) {
					stop();
					cache.trimIdle();
				}
			};
		},
		close: () => {
			listeners.clear();
			stop();
			seen.clear();
			shown.clear();
			knownEvents.clear();
			knownMessages.clear();
			breakdowns.clear();
			derivedFrom = undefined;
			primed = false;
			cache.clear();
		},
	};
}
