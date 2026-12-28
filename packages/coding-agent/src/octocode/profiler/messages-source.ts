import type { ModelPriceSource } from "../../core/cache-stats.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import type { Db } from "../../../../db/src/api.ts";
import type { CommandContext } from "../../core/features/index.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { workspaceDb } from "../../storage/workspace-database.ts";
import type { FeedNotice } from "../team/feed.ts";
import { teamFeedSource } from "../team/feed-read.ts";
import type { Team } from "../team/session.ts";
import type { MessagesData } from "../team/messages/page.ts";
import { teamScope } from "../team/store/workspace.ts";
import { prepare } from "./entries.ts";
import { internalNotices, transcriptNear } from "./notices.ts";
import { TranscriptCache } from "./transcript-cache.ts";
import { projectEntry } from "./transcript-read.ts";
import { memberTranscript } from "./transcripts.ts";

/** What `/messages` reads: the shared database, the team, the viewer and its own session file. */
export interface MessagesSources {
	db: Db;
	/** The team id (`teamScope`). */
	/** The file holding session rows; `db` when they share one. */
	machine?: Db;
	team: string;
	members: () => readonly Member[];
	/** The viewer's checkout, so its folder is `main`. */
	root?: string;
	/** The viewer's own session file, for notices its transcript holds. */
	ownFile?: () => string | undefined;
	ownId?: string;
	/** Prices a full cache miss as the session scan does. */
	models?: ModelPriceSource;
}

/**
 * Transcripts read incrementally (an appended file parses only its new lines) with a byte cap, so a poll of a long,
 * growing session costs a stat and its new lines instead of a full synchronous re-read on the main thread. A session's
 * file is written with its first message: before that (or past the size cap) its transcript is empty, not an error.
 */
function transcripts(models?: ModelPriceSource): {
	read(file: string, active?: boolean): ReturnType<typeof prepare>;
} {
	const cache = new TranscriptCache(undefined, models);
	return { read: (file, active = false) => cache.load(file, { active }) ?? prepare([], models) };
}

/** The page's ports: the feed (notices read only when asked) and the transcript reader. */
export function messagesPorts(sources: MessagesSources): MessagesData {
	const cache = transcripts(sources.models);
	const fileOf = (id: string, sessionId?: string): string | undefined =>
		(id === sources.ownId ? sources.ownFile?.() : undefined) ??
		memberTranscript(sources.db, { id, ...(sessionId ? { sessionId } : {}) }, sources.machine);
	const notices = (): FeedNotice[] => {
		const files = new Map<string, string>();
		for (const member of sources.members()) {
			const file = fileOf(member.id, member.sessionId);
			if (file) files.set(member.id, file);
		}
		const own = sources.ownId ? fileOf(sources.ownId) : undefined;
		if (sources.ownId && own) files.set(sources.ownId, own);
		return [...files].flatMap(([id, file]) => internalNotices(id, cache.read(file, id === sources.ownId)));
	};
	return {
		feed: teamFeedSource({
			db: sources.db,
			team: sources.team,
			members: sources.members,
			...(sources.root ? { root: sources.root } : {}),
			notices,
			transcriptNear: (agentId, at) => {
				const file = fileOf(agentId);
				return file ? transcriptNear(agentId, cache.read(file, agentId === sources.ownId), at) : undefined;
			},
		}),
		transcript: (ref) => {
			const file = fileOf(ref.agentId, ref.sessionId);
			// This session's own transcript is being written: it stays parsed however large, as the live feed polls it.
			const entry = file ? cache.read(file, ref.agentId === sources.ownId).entries[ref.entry] : undefined;
			return entry ? projectEntry(entry, ref.entry) : undefined;
		},
	};
}

/** The ports of `/messages` for this session: its workspace's file, the team its folder belongs to, the live members and its own session file. */
export function liveMessagesData(
	ctx: Pick<CommandContext, "cwd" | "sessionManager" | "modelRegistry">,
	team: Pick<Team, "id" | "members">,
	env: NodeJS.ProcessEnv = process.env,
): MessagesData {
	const members = () => team.members();
	const root = members().find((member) => member.id === team.id)?.checkout;
	return messagesPorts({
		db: workspaceDb(ctx.cwd, env).agent.db,
		machine: sharedAgentDb(env).db,
		team: teamScope(ctx.cwd, env),
		members,
		...(root ? { root } : {}),
		...(team.id ? { ownId: team.id } : {}),
		ownFile: () => ctx.sessionManager.getSessionFile(),
		models: { getModel: (provider, id) => ctx.modelRegistry.find(provider, id) },
	});
}
