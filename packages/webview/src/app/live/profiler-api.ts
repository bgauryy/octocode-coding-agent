import {
	type FeedCursor,
	PROFILER_PATHS,
	type ProfileAgents,
	type ProfileInsights,
	type ProfileMessages,
	type ProfileRequests,
	type ProfileTimeline,
	type ProfileTranscript,
	type ProfileUpdate,
	WORKSPACE_ROUTES,
} from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { bearer } from "../../access.ts";
import {
	isProfileAgent,
	isProfileEvent,
	isProfileFinding,
	isProfileMessage,
	isProfileRequest,
	isFeedCursor,
	isProfileTranscriptEntry,
} from "../../profiler-guards.ts";
import { requestBlob, requestJson } from "../../request.ts";
import { scopedRoute } from "../../scope.ts";

/** The profiler's route and a path under it, scoped like every other host route. */
function profilerRoute(path: string = ""): string {
	return `${scopedRoute(WORKSPACE_ROUTES.profiler)}${path}`;
}

/** The cache profiler's authenticated reads; the host derives every number, the page only draws them. */
export function createProfilerApi(access: string) {
	const headers = bearer(access);
	const read = (path: string, signal: AbortSignal | undefined, failure: string) =>
		requestJson(profilerRoute(path), { headers, signal }, failure);
	return {
		profilerAgents: async (signal?: AbortSignal, viewer?: string): Promise<ProfileAgents> => {
			const query = viewer ? `?${new URLSearchParams({ viewer })}` : "";
			const value = await read(`${PROFILER_PATHS.agents}${query}`, signal, "Could not load the profiler");
			if (
				!isRecord(value) ||
				typeof value.sessionId !== "string" ||
				!Array.isArray(value.agents) ||
				!value.agents.every(isProfileAgent)
			)
				throw new Error("Invalid profiler response");
			return value as unknown as ProfileAgents;
		},
		profilerUnwatch: (viewer?: string): Promise<unknown> => {
			const query = new URLSearchParams({ watch: "0", ...(viewer ? { viewer } : {}) });
			return read(`${PROFILER_PATHS.agents}?${query}`, undefined, "Could not release the profiler");
		},
		/** One page of an agent's requests after `after` (all from the start when absent). */
		profilerRequests: async (agentId: string, after?: number, signal?: AbortSignal): Promise<ProfileRequests> => {
			const query = after === undefined ? "" : `?${new URLSearchParams({ after: String(after) })}`;
			const value = await read(
				`${PROFILER_PATHS.agents}/${encodeURIComponent(agentId)}${query}`,
				signal,
				"Could not load the agent's requests",
			);
			if (
				!isRecord(value) ||
				value.agentId !== agentId ||
				typeof value.hasMore !== "boolean" ||
				!Array.isArray(value.requests) ||
				!value.requests.every((request) => isProfileRequest(request) && request.agentId === agentId)
			)
				throw new Error("Invalid profiler requests response");
			return value as unknown as ProfileRequests;
		},
		/** Events and messages since `since` (all when absent); ask again with the returned `until` while `hasMore`. */
		profilerTimeline: async (since?: number, signal?: AbortSignal): Promise<ProfileTimeline> => {
			const query = since === undefined ? "" : `?${new URLSearchParams({ since: String(since) })}`;
			const value = await read(`${PROFILER_PATHS.timeline}${query}`, signal, "Could not load the timeline");
			if (
				!isRecord(value) ||
				typeof value.until !== "number" ||
				typeof value.hasMore !== "boolean" ||
				!Array.isArray(value.events) ||
				!value.events.every(isProfileEvent) ||
				!Array.isArray(value.messages) ||
				!value.messages.every(isProfileMessage)
			)
				throw new Error("Invalid timeline response");
			return value as unknown as ProfileTimeline;
		},
		/** The newest `limit` messages of the session whatever their age, with the internal notices. */
		profilerMessages: async (limit: number, before?: FeedCursor, signal?: AbortSignal): Promise<ProfileMessages> => {
			const query = new URLSearchParams({ limit: String(limit) });
			if (before) {
				query.set("beforeAt", String(before.at));
				query.set("beforeKey", before.key);
			}
			const value = await read(`${PROFILER_PATHS.messages}?${query}`, signal, "Could not load older messages");
			if (
				!isRecord(value) ||
				!Array.isArray(value.messages) ||
				!value.messages.every(isProfileMessage) ||
				(value.next !== undefined && !isFeedCursor(value.next))
			)
				throw new Error("Invalid messages response");
			return { messages: value.messages, ...(value.next ? { next: value.next } : {}) };
		},
		/** The entries around one transcript entry of an agent: the sender's thinking and output near a message. */
		profilerTranscript: async (
			agentId: string,
			entry: number,
			sessionId?: string,
			signal?: AbortSignal,
		): Promise<ProfileTranscript> => {
			const query = new URLSearchParams({ agent: agentId, entry: String(entry) });
			if (sessionId) query.set("session", sessionId);
			const value = await read(`${PROFILER_PATHS.transcript}?${query}`, signal, "Could not load the transcript");
			if (
				!isRecord(value) ||
				value.agentId !== agentId ||
				!Array.isArray(value.entries) ||
				!value.entries.every(isProfileTranscriptEntry)
			)
				throw new Error("Invalid transcript response");
			return { agentId, entry, entries: value.entries };
		},
		/** The trace export as a file: the host refuses it without the token, so a plain link cannot fetch it. */
		profilerTrace: (signal?: AbortSignal): Promise<Blob> =>
			requestBlob(profilerRoute(PROFILER_PATHS.trace), { headers, signal }, "Could not export the trace"),
		profilerInsights: async (signal?: AbortSignal): Promise<ProfileInsights> => {
			const value = await read(PROFILER_PATHS.insights, signal, "Could not load the insights");
			if (!isRecord(value) || !Array.isArray(value.findings) || !value.findings.every(isProfileFinding))
				throw new Error("Invalid insights response");
			return value as unknown as ProfileInsights;
		},
	};
}

/** Live frames fan out to the profiler view while it is mounted; a frame that arrives before it mounts is not kept. */
export class ProfilerFeed {
	private readonly listeners = new Set<(update: ProfileUpdate) => void>();
	subscribe(listener: (update: ProfileUpdate) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	emit(update: ProfileUpdate): void {
		for (const listener of this.listeners) listener(update);
	}
}
