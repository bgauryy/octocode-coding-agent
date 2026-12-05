import { BACKLOG_ITEM_ENV, envFlag, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import type { ChangeNotice } from "@octocodeai/octocode-contracts/change-notice";
import type { FeatureContext, FeatureSetup } from "../../../core/features/index.ts";
import path from "node:path";
import { isChangeTool } from "../../../core/tools/tool-names.ts";
import { mutatedPaths } from "../../tool-input/file-input.ts";
import { backlog } from "../../../../../db/src/api.ts";
import { workspaceDb } from "../../../storage/workspace-database.ts";
import type { PathChangedPayload } from "../../events/hook-lifecycle.ts";
import type { Team } from "../session.ts";
import { ChangeNotices } from "./notices.ts";
import type { HeldPath, OwnTargets } from "./types.ts";

/** A command as a notice names it: its first line, at most 40 characters. */
const shortCommand = (command: string): string => {
	const line = command.trim().split("\n")[0] ?? "";
	return line.length > 40 ? `${line.slice(0, 39)}…` : line || "bash";
};
import { changeNoticePlan } from "./plan.ts";

/** The `PathChanged` hook payload of one entry. */
const pathChangedPayload = (notice: ChangeNotice): PathChangedPayload => ({
	path: notice.path,
	actor: notice.actor,
	...(notice.agents[0] ? { agent: notice.agents[0] } : {}),
	kind: notice.kind,
	relation: notice.relation,
	held_path: notice.heldPath,
	...(notice.item ? { item: notice.item } : {}),
	...(notice.during ? { during: notice.during } : {}),
});

export interface ChangeNoticeOptions {
	/** A subagent's held item is its delegated one; default: `OCTOCODE_SUBAGENT` of the environment. */
	isSubagent?: boolean;
	/** What the session's active `notify` waits name (`timer/waits.ts`): their changes stay quiet. */
	waiting: (cwd: string, session: string) => { agents: string[]; paths: string[] };
	/**
	 * The paths a `bash` command writes (absolute; a `/`-ended one is a folder), from the shell guard's parse, or
	 * `"unconfined"` when it may write where the parse cannot name (an opaque change, inline code, an unparsed line), or
	 * `[]` when it writes nothing. Absent: every command is unconfined. A change no agent recorded while an unconfined
	 * command runs is told, marked with the command: it may be the command's own.
	 */
	shellTargets?: (command: string, cwd: string) => string[] | "unconfined";
	/** Fires the `PathChanged` hook; absent where hooks do not run. */
	hook?: (payload: PathChangedPayload, ctx: FeatureContext) => Promise<void>;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
}

/**
 * Tells this session when a path it holds (its reservations, the paths of the items it holds) changes under another
 * agent, the user or another process (`team.changeNotices`), through the shared watcher pool. The notice is a team
 * notice, appended at the next step; changes are flushed at each turn end and when a run starts.
 */
export function registerChangeNotices(
	api: FeatureSetup,
	team: Pick<Team, "id" | "members" | "editLog" | "notice">,
	options: ChangeNoticeOptions,
): void {
	const env = options.env ?? process.env;
	const isSubagent = options.isSubagent ?? envFlag(env, SUBAGENT_ENV);
	const settings = () => api.settings.get().team ?? {};
	let ctx: FeatureContext | undefined;
	const db = () => (ctx ? workspaceDb(ctx.cwd, env) : undefined);
	const workspace = () => team.editLog()?.workspace;

	const heldItems = (): HeldPath[] => {
		const found = db();
		const session = ctx?.sessionManager.getSessionId();
		if (!found || !session) return [];
		const delegated = isSubagent ? env[BACKLOG_ITEM_ENV]?.trim() : undefined;
		const snap = backlog.snapshot(found.agent.db, found.workspace.id);
		const mine = snap.items.filter(
			(row) =>
				row.seq !== null &&
				(delegated
					? `B${row.seq}` === delegated
					: row.state === "ongoing" && (row.assignee === session || row.assignee === team.id)),
		);
		return mine.flatMap((row) => {
			const item = backlog.itemBySeq(found.agent.db, found.workspace.id, row.seq);
			return (item?.paths ?? "")
				.split("\n")
				.filter(Boolean)
				.map((path) => ({ path, item: `B${row.seq}` }));
		});
	};

	const notices = new ChangeNotices({
		workspace,
		self: () => team.id,
		held: () => {
			const me = team.id ? team.members().find((member) => member.id === team.id) : undefined;
			const locks = (me?.locks ?? []).map((path) => ({ path }));
			const items = heldItems().filter((entry) => !locks.some((lock) => lock.path === entry.path));
			return [...locks, ...items];
		},
		edits: (sinceMs) =>
			(team.editLog()?.changes({ withinMs: Math.max(0, Date.now() - sinceMs) }) ?? []).map((change) => ({
				path: change.path,
				agent: change.agents[0] ?? "",
				at: change.at,
				...(change.reason ? { reason: change.reason } : {}),
			})),
		waiting: () => {
			const session = ctx?.sessionManager.getSessionId();
			return ctx && session ? options.waiting(ctx.cwd, session) : { agents: [], paths: [] };
		},
		plan: (facts) => changeNoticePlan(facts),
		deliver: (text, quiet) => void team.notice(text, quiet ? "next-turn" : "next-step"),
		children: () => {
			const live = team.members();
			const mine = new Set<string>();
			for (let grew = true; grew;) {
				grew = false;
				for (const member of live)
					if (member.parentId && (member.parentId === team.id || mine.has(member.parentId)) && !mine.has(member.id)) {
						mine.add(member.id);
						grew = true;
					}
			}
			return [...mine];
		},
		...(options.hook
			? {
					hook: async (notice: ChangeNotice) => {
						if (ctx) await options.hook!(pathChangedPayload(notice), ctx);
					},
				}
			: {}),
		related: () => settings().relatedChangeNotices !== false,
		...(options.now ? { now: options.now } : {}),
	});
	const enabled = () => settings().changeNotices !== false && team.id !== undefined;
	const flush = async () => {
		if (!enabled()) return notices.stop();
		notices.refresh();
		notices.flush();
	};

	api.bus.on("session_start", async (_event, context) => {
		ctx = context;
	});
	api.bus.on("agent_start", async () => {
		notices.setRunning(true);
		await flush();
	});
	api.bus.on("turn_end", async () => flush());
	api.bus.on("agent_settled", async () => {
		notices.setRunning(false);
		// A reservation taken or released in the run changes what is watched before the next change arrives.
		if (enabled()) notices.refresh();
	});
	/** What a tool call is about to write: `file`/`edit` its own paths, `bash` what its parse names; undefined for a read. */
	const targetsOf = (toolName: string, args: unknown, cwd: string): OwnTargets | undefined => {
		if (isChangeTool(toolName)) return mutatedPaths(toolName, args).map((file) => path.resolve(cwd, file));
		if (toolName !== "bash") return undefined;
		const input = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
		if (typeof input.command !== "string") return { command: "bash" };
		const unconfined = { command: shortCommand(input.command) };
		if (input.type === "powershell" || !options.shellTargets) return unconfined;
		const targets = options.shellTargets(input.command, cwd);
		if (targets === "unconfined") return unconfined;
		return targets.length > 0 ? targets : undefined;
	};
	const writes = new Map<string, () => void>();
	api.bus.on("tool_execution_start", async (event) => {
		const targets = targetsOf(event.toolName, event.args, ctx?.cwd ?? process.cwd());
		if (targets !== undefined) writes.set(event.toolCallId, notices.writeStarted(targets));
	});
	api.bus.on("tool_execution_end", async (event) => {
		writes.get(event.toolCallId)?.();
		writes.delete(event.toolCallId);
		if (event.toolName === "coordinate" && enabled()) notices.refresh();
	});
	api.bus.on("session_shutdown", async () => {
		for (const ended of writes.values()) ended();
		writes.clear();
		notices.stop();
	});
}
