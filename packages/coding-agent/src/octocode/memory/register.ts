import type { FeatureSetup, FeatureContext } from "../../core/features/index.ts";
import type { Permission } from "../permission/ask.ts";
import { notify, type Subcommands } from "../shared/commands.ts";
import { envFlag, MEMORY_AUTO_ENV } from "@octocodeai/octocode-common/env";
import { claimedSubject, delegatedSubject, type RecallSubject } from "./claimed-item.ts";
import { registerMemoryCommand } from "./command.ts";
import { storeUnavailable } from "./errors.ts";
import type { SmallModel } from "./file/passes.ts";
import { consolidateDatabase } from "./db-pass/pass.ts";
import { registerMemoryReflection } from "./file/reflect.ts";
import { registerMemorySection } from "./file/section.ts";
import { memorySettings } from "./file/settings.ts";
import { fileMemberIds, type MemoryFileSync, repeatsOf } from "./file/sync.ts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import {
	type Injection,
	MEMORY_MESSAGE_TYPE,
	memoryMessageText,
	RECALLED_TOOL_DETAILS,
	selectInjection,
	sessionInjections,
	unchangedIds,
} from "./inject.ts";
import { recalledMemories, recallNotice } from "./recall-notice.ts";
import { noteOnlyInjection, sessionNoteLead } from "./session-notes-inject.ts";
import { sessionNotes } from "./session-notes.ts";
import { memoryStore } from "./store.ts";
import { createMemoryTool, type RecentChanges } from "../native/tools/memory/tool.ts";

/** Notes an item's title and goal find together, beside those for the places it names. */
const TOP_K = 4;

/** What an entry records of its recalled notes: `sessionInjections` reads it back. `item` is the backlog item they were recalled for. */
const recallDetails = (injection: Injection, item?: string) => ({
	...(item ? { recallKey: item } : {}),
	ids: injection.ids,
	updated: injection.updated,
	titles: injection.titles,
	scopes: injection.scopes,
});

/**
 * Durable memories: the MEMORY.md files in the `memory` prompt section (`file/section.ts`) and the passes that keep them
 * (`file/reflect.ts`), the `memory` tool, which
 * also writes a workspace or global note's line to its file, recall when work on a backlog item starts (its claim, or a
 * child started with it; `memory.recall` says for which sessions), and `/memory`. A prompt recalls nothing: the agent
 * searches when it needs a note. A session only starts in a trusted folder, so project memories are always eligible. The
 * user sees which memories were recalled; the notice does not reach the model.
 */
export function registerMemory(
	api: FeatureSetup,
	options: {
		commands: Subcommands;
		isSubagent: boolean;
		permission: Permission;
		env?: NodeJS.ProcessEnv;
		/**
		 * The `small` purpose's caller (`subagents/small-call.ts`) the reflection and consolidation passes use
		 * (`file/reflect.ts`); without it they make no model call.
		 */
		small?: SmallModel;
		/** The workspace edit log a search naming `paths` reads. */
		editLog?: () => RecentChanges | undefined;
	},
) {
	const env = options.env ?? process.env;
	const storeFor = (ctx: Pick<FeatureContext, "cwd">) => memoryStore(ctx.cwd, env);
	const autoEnv = () => envFlag(env, MEMORY_AUTO_ENV, true);
	const settings = () => memorySettings(api.settings.get());
	/** Recall for this session: `memory.recall` (`main` leaves subagents out) unless the environment turned it off. */
	const recallOn = () => {
		const recall = settings().recall;
		return autoEnv() && (recall === "all" || (recall === "main" && !options.isSubagent));
	};
	// The AGENTS.md files this session loaded, for the check that a new MEMORY.md line does not repeat them.
	let contextFiles: ReadonlyArray<{ path: string; content: string }> = [];
	let repeats: { files: typeof contextFiles; check: (text: string) => string | undefined } | undefined;
	const files: MemoryFileSync = {
		settings,
		repeats: () => {
			if (repeats?.files !== contextFiles) repeats = { files: contextFiles, check: repeatsOf(contextFiles) };
			return repeats.check;
		},
		env,
	};
	let failedSession: string | undefined;
	const section = registerMemorySection(api, { isSubagent: options.isSubagent, env, store: storeFor });

	/** Memories' recall, with the session's notes the model cannot see in front; either alone makes a message. */
	const hiddenMessage = (injection: Injection | undefined, recallKey?: string) =>
		injection && {
			message: {
				customType: MEMORY_MESSAGE_TYPE,
				content: memoryMessageText(injection.content),
				display: false,
				// Counted as used once the message is committed (`message_end`), not when it is offered: a prompt that never runs
				// does not use its memories.
				details: {
					...recallDetails(injection, recallKey),
					...(injection.sessionNotes ? { sessionNotes: injection.sessionNotes } : {}),
				},
			},
		};

	/**
	 * The notes for the backlog item `find` names, unless this branch already shows the ones recalled for it. A store that
	 * cannot serve now never blocks a request: notify once until retrieval recovers. Any other error is a defect and
	 * reaches the log.
	 */
	const recallFor = (
		ctx: FeatureContext,
		find: () => RecallSubject | undefined,
		lead?: ReturnType<typeof sessionNoteLead>,
	): { injection: Injection; item: string } | undefined => {
		if (!recallOn()) return undefined;
		try {
			const subject = find();
			if (!subject) return undefined;
			const store = storeFor(ctx);
			const earlier = sessionInjections(ctx.sessionManager);
			if (earlier.recallKey === subject.item) return undefined;
			const [query = "", ...titles] = subject.titles;
			const contextWindow = ctx.model?.contextWindow;
			const injection = selectInjection(store, {
				query,
				also: [...titles, ...subject.goals],
				places: subject.places,
				scope: "all",
				// A title-only note already present in MEMORY.md needs no additional injection.
				seen: new Set([...unchangedIds(store, earlier.injected), ...fileMemberIds(store, section.lineKeys())]),
				headerInContext: earlier.headerInContext,
				topK: TOP_K,
				cwd: ctx.cwd,
				...(contextWindow ? { contextWindow } : {}),
				...(lead && lead.lines.length > 0 ? { lead } : {}),
			});
			failedSession = undefined;
			return injection && injection.ids.length > 0 ? { injection, item: subject.item } : undefined;
		} catch (error) {
			if (!storeUnavailable(error)) throw error;
			const session = ctx.sessionManager.getSessionId();
			if (failedSession !== session) {
				failedSession = session;
				notify(
					ctx.ui,
					"Memory recall failed; saved memories were not loaded. Use /memory to inspect the error.",
					"warning",
				);
			}
			return undefined;
		}
	};

	/** Session notes belong to the session, not to the memory store or its recall: one the model cannot see is always sent. */
	const unseenNotes = (ctx: FeatureContext) =>
		sessionNoteLead(sessionNotes(ctx.sessionManager), ctx.model?.contextWindow);
	const notesMessage = (ctx: FeatureContext, lead: ReturnType<typeof sessionNoteLead>) =>
		lead.lines.length > 0
			? hiddenMessage(noteOnlyInjection(lead, sessionInjections(ctx.sessionManager).headerInContext))
			: undefined;

	api.bus.on("before_agent_start", async (event, ctx) => {
		contextFiles = event.systemPromptOptions.contextFiles;
		const lead = unseenNotes(ctx);
		const recalled = options.isSubagent ? recallFor(ctx, () => delegatedSubject(ctx, options), lead) : undefined;
		return recalled ? hiddenMessage(recalled.injection, recalled.item) : notesMessage(ctx, lead);
	});

	// An overflow compaction retries the turn with `continue()`, which sends no `before_agent_start`: the session notes the
	// summary replaced would stay out of the retry's request. They are sent again here, before it, only when the compaction
	// left them out of context, so the retry adds no bytes when a kept message still shows them.
	api.bus.on("session_compact", async (event, ctx) => {
		if (!event.willRetry) return;
		const injection = notesMessage(ctx, unseenNotes(ctx));
		if (!injection) return;
		await api.session.sendMessage(injection.message, { triggerTurn: false });
	});

	/** Counts memories as used through the database writer: another process holding the write lock never stalls this thread. */
	const markUsed = async (ctx: FeatureContext, ids: number[]) => {
		try {
			await storeFor(ctx).markUsed(ids);
		} catch (error) {
			// A missing agent DB or a busy writer never blocks a turn; only the usage mark is lost.
			if (!storeUnavailable(error)) throw error;
		}
	};

	api.bus.on("message_end", async (event, ctx) => {
		const { message } = event;
		if (message.role !== "custom" || message.customType !== MEMORY_MESSAGE_TYPE) return;
		const { ids } = asRecord(message.details);
		if (!Array.isArray(ids)) return;
		await markUsed(
			ctx,
			ids.filter((id): id is number => typeof id === "number"),
		);
	});

	// Its pass at the first run checks lines against the AGENTS.md files the `before_agent_start` above took.
	registerMemoryReflection(api, {
		isSubagent: options.isSubagent,
		env,
		store: storeFor,
		files,
		...(options.small ? { small: options.small } : {}),
	});

	// The notes for a claimed item end the claim's own reply, so nothing the provider cached before it changes.
	api.bus.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "backlog" || event.isError || event.parentToolCallId) return undefined;
		if (!event.content.some((part) => part.type === "text")) return undefined;
		const recalled = recallFor(ctx, () => claimedSubject(ctx, event.input, options));
		if (!recalled) return undefined;
		const { injection, item } = recalled;
		if (ctx.hasUI && !options.isSubagent)
			notify(ctx.ui, recallNotice(item, injection.ids, recalledMemories(injection), process.stdout.columns), "info");
		await markUsed(ctx, injection.ids);
		return {
			content: [...event.content, { type: "text" as const, text: `\n\n${memoryMessageText(injection.content)}` }],
			details: { ...asRecord(event.details), [RECALLED_TOOL_DETAILS]: recallDetails(injection, item) },
			...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
		};
	});
	if (!options.isSubagent)
		registerMemoryCommand(options.commands, {
			store: storeFor,
			autoEnv,
			sync: files,
			...(options.small
				? {
						consolidate: (ctx, store) =>
							consolidateDatabase(
								ctx,
								{
									api,
									store,
									env,
									small: settings().reflection && options.small?.label(ctx) ? options.small : undefined,
									timeoutMs: 60_000,
								},
								"review",
							),
					}
				: {}),
		});
	api.tools.register(
		createMemoryTool(storeFor, {
			isSubagent: options.isSubagent,
			permission: options.permission,
			appendEntry: (type, data) => api.session.appendEntry(type, data),
			files,
			...(options.editLog ? { editLog: options.editLog } : {}),
		}),
	);
}
