import { type FeatureSetup, readsMessagesOnly, sampled } from "../../../core/features/index.ts";
import { resolveToolPath } from "../../shared/home.ts";
import { modelLookup, optionalString, unpricedModel } from "../../shared/util.ts";
import { errorMessage, isRecord } from "@octocodeai/octocode-contracts/guards";
import { BACKLOG_ITEM_ENV } from "@octocodeai/octocode-common/env";
import { diffStats } from "../../shared/file-outcomes.ts";
import { unjoinedAgent } from "../edits.ts";
import { modelRoute } from "../identity.ts";
import type { Team } from "../session.ts";
import { teamNameToResume } from "../session/rejoin.ts";
import { isChangeTool } from "../../../core/tools/tool-names.ts";

/** The session events the team follows: its membership, activity, mail delivery and the record of who changed which file. */
export function registerTeamEvents(
	api: FeatureSetup,
	team: Team,
	beforeLeave?: (reason: string) => Promise<unknown>,
	shellChanges?: (command: string) => Promise<string[]>,
): void {
	api.bus.on("session_start", async (event, ctx) => {
		team.idle.bindSession(ctx.sessionManager.getSessionId());
		return team.start(ctx, teamNameToResume(ctx.sessionManager.getBranch(), event.reason));
	});
	api.bus.on("session_shutdown", async (event) => {
		team.idle.bindSession(undefined);
		try {
			// The shutdown's reason (`reload`, `quit`…) names what stopped the subagents in their reports.
			await beforeLeave?.(event.reason);
		} finally {
			await team.stop();
		}
	});
	api.bus.on("agent_start", async () => {
		team.onAgentStart();
		team.idle.attemptStarted();
	});
	api.bus.on("agent_end", async () => {
		team.idle.attemptEnded();
	});
	// The model or its tools at work, as a subagent's parent counts it (`subagents/liveness.ts` MODEL_EVENTS): a main session's
	// own progress for the idle-agent rule (`team/session/idle.ts`).
	api.bus.on("turn_start", async () => team.onProgress());
	api.bus.on("message_start", async () => team.onProgress());
	api.bus.on(
		"message_update",
		sampled(async () => team.onProgress()),
	);
	api.bus.on("tool_execution_update", async () => team.onProgress());
	api.bus.on("session_before_compact", async () => {
		team.idle.compactingStarted();
	});
	api.bus.on("session_compact_failed", async () => {
		team.idle.compactingEnded();
	});
	api.bus.on("agent_settled", async (event) => {
		team.idle.runSettled();
		return team.onAgentSettled(event.outcome?.status, event.aborted);
	});
	// The loop reads queued steering right after `turn_end`: mail that arrived while the tools ran joins the next request
	// instead of waiting for the tick. A final turn (no tools) is left to the tick, so waiting mail adds no model call.
	api.bus.on("turn_end", async (event) => {
		team.onProgress();
		if (event.toolResults.length > 0) team.deliverMail(true);
		return undefined;
	});
	// Team mail is delivered when the model is called with it. Octocode emits `context` before every model call, whichever way
	// a message entered the conversation (message_start reaches features only for steered and prompted messages).
	api.bus.on(
		"context",
		readsMessagesOnly(async (event) => {
			team.onContext(event.messages);
			return undefined;
		}),
	);
	// Mail that reached the transcript and was then compacted away is carried by the summary: no later `context` event
	// lists it, so it would stay unseen and hold back newer mail. Mail in the kept range is still seen by the next call.
	api.bus.on("session_compact", async (event, ctx) => {
		team.idle.compactingEnded();
		const summarized: Array<{ role: "custom"; customType: string; details: unknown }> = [];
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.id === event.compactionEntry.firstKeptEntryId || entry.id === event.compactionEntry.id) break;
			if (entry.type === "custom_message")
				summarized.push({ role: "custom", customType: entry.customType, details: entry.details });
		}
		team.onContext(summarized);
		return undefined;
	});
	// Who changed which file, for `coordinate changes`: `file` by its outcomes (a batch can partly fail), `bash` by the
	// paths its parse names. A command is only on the start event, so it waits here for the end; a blocked or failed call
	// ends as an error and records nothing.
	const commands = new Map<string, string>();
	// A change tool's `mainGoal` is on its start event only; it is recorded with the files the call changed.
	const goals = new Map<string, string>();
	api.bus.on("tool_execution_start", async (event) => {
		if (!event.parentToolCallId) {
			team.idle.toolStarted(event.toolCallId);
			team.onToolStart();
		} else {
			team.onProgress();
		}
		if (isChangeTool(event.toolName) && isRecord(event.args)) {
			const goal = optionalString(event.args.mainGoal)?.trim();
			if (goal) goals.set(event.toolCallId, goal);
		}
		if (event.toolName === "bash" && shellChanges && isRecord(event.args) && event.args.type !== "powershell") {
			const command = optionalString(event.args.command);
			if (command !== undefined) commands.set(event.toolCallId, command);
		}
	});
	api.bus.on("tool_execution_end", async (event, ctx) => {
		if (!event.parentToolCallId) team.idle.toolEnded(event.toolCallId);
		else team.onProgress();
		const command = commands.get(event.toolCallId);
		commands.delete(event.toolCallId);
		const mainGoal = goals.get(event.toolCallId);
		goals.delete(event.toolCallId);
		// A `file` batch in which a query failed is an error result; its outcomes still name the changes it applied.
		if (event.isError && !isChangeTool(event.toolName)) return;
		let written: string[] = [];
		if (command !== undefined) {
			try {
				written = (await shellChanges?.(command)) ?? [];
			} catch {
				// A command the parse cannot read records nothing.
			}
		}
		const outcomes =
			isChangeTool(event.toolName) && isRecord(event.result) && isRecord(event.result.details)
				? event.result.details.outcomes
				: undefined;
		const entries = Array.isArray(outcomes) ? outcomeEntries(outcomes) : written.map((file) => ({ file }));
		if (entries.length === 0) return;
		try {
			const log = team.editLog();
			const session = ctx.sessionManager.getSessionId();
			const item = process.env[BACKLOG_ITEM_ENV]?.trim() || log?.itemOf(session, team.id);
			log?.recordDetailed(
				team.id ?? unjoinedAgent(),
				event.toolName,
				entries.map(({ file, ...detail }) => ({
					file: resolveToolPath(ctx.cwd, file),
					...detail,
					...(mainGoal ? { mainGoal } : {}),
				})),
				{ ...(item ? { item } : {}), ...(session ? { session } : {}) },
			);
		} catch (error) {
			// The tool result stands; the missing record only makes `coordinate changes` less complete, which the user is told.
			const text = `An edit could not be recorded for \`coordinate changes\`: ${errorMessage(error)}`;
			ctx.ui.notify(text, "warning");
		}
	});
	// `provider/id:thinking`: `coordinate list` and the panel show every agent's route and effort, so a coordinator sees what each child runs on.
	api.bus.on("message_end", async (event, ctx) => {
		team.onProgress();
		if (event.message.role !== "assistant") return;
		const { provider, model } = event.message;
		const same = ctx.model?.id === model ? ctx.model : undefined;
		team.onUsage(
			event.message.usage,
			model
				? modelRoute({ provider, id: model, reasoning: same?.reasoning }, api.models.getThinkingLevel())
				: undefined,
			unpricedModel(event.message, modelLookup(ctx)) !== undefined,
		);
	});
	api.bus.on("model_select", async (event) => {
		team.setModel(modelRoute(event.model, api.models.getThinkingLevel()));
	});
	api.bus.on("thinking_level_select", async (event, ctx) => {
		team.setModel(modelRoute(ctx.model, event.level));
	});
}

/** The applied queries of a change tool's outcomes: the file, the query's reason and its added and removed lines. */
function outcomeEntries(
	outcomes: unknown[],
): Array<{ file: string; reason?: string; added?: number; removed?: number }> {
	return outcomes.flatMap((outcome) => {
		if (!isRecord(outcome) || outcome.ok !== true || typeof outcome.path !== "string") return [];
		const reason = optionalString(outcome.reason)?.trim();
		const stats = typeof outcome.diff === "string" ? diffStats(outcome.diff) : undefined;
		return [{ file: outcome.path, ...(reason ? { reason } : {}), ...stats }];
	});
}
