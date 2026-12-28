import { readOnlyRole } from "../../../permission/read-only-role.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import { textResultDisplay } from "../../../render/display.ts";
import path from "node:path";
import { StringEnum } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import type { FeatureSetup, FeatureContext, ToolCallEvent } from "../../../../core/features/index.ts";
import type { GateVerdict } from "../../../permission/judge.ts";
import { resolveToolPath } from "../../../shared/home.ts";
import { resultBlock, toolHeader } from "../../../render/tool.ts";
import { contentText, firstLine, textResult } from "../../../shared/util.ts";
import { childAsks } from "../../../team/asks.ts";
import { EDIT_RETENTION_MINUTES } from "../../../team/edits.ts";
import { registerBreakAttribution } from "../../../team/break-attribution.ts";
import { registerReadDigest } from "../../../team/read-digest.ts";
import { registerConfinedNote } from "../../../team/node-confine.ts";
import { plural } from "../../../shared/text.ts";
import { timedTool, timingOf } from "../../../render/rows.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { checkGoal } from "../../../team/identity.ts";
import { describeMembers } from "../../../team/member-list.ts";
import { outsideAgents } from "../../../team/unattributed.ts";
import { describeChanges } from "../../../team/routing.ts";
import type { Team } from "../../../team/session.ts";
import { type ChildBudgets, childStanding, grantRequests } from "../../../team/tools/grant.ts";
import { registerTeamEvents } from "../../../team/tools/events.ts";
import { type PeerRoute, registerMessageRenderer, registerSendMessageTool } from "../../../team/tools/messages.ts";
import { registerRecordedSpend } from "../../../team/tools/spend.ts";
import type { DescribeWorktrees, MergeAgent, MergeBranch, StopAgent } from "./callbacks.ts";
import { lockAction } from "./lock.ts";
import { createReservationGate, type GateOptions } from "./reservation-gate.ts";
import { type CoordinateParams, coordinateSummary } from "./text.ts";

const DEFAULT_CHANGES_WINDOW_MIN = 60;
const DEFAULT_CHANGES_LIMIT = 20;

/**
 * Registers the team tools and events; returns the reservation gate for the tool-call pipeline (`index.ts`).
 * `stopAgent` stops a background subagent this session started (wired by `index.ts` from the subagents domain); unset
 * in a subagent, which cannot start any. `beforeLeave` runs at session shutdown before this agent leaves the team:
 * the subagents it stops can still message it and release their reservations while it is a member.
 */
export function registerCollab(
	api: FeatureSetup,
	team: Team,
	options: GateOptions & {
		stopAgent?: StopAgent;
		/** Lands an isolated child's saved ref (wired by `index.ts` from the subagents domain); unset in a subagent. */
		mergeAgent?: MergeAgent;
		/** Lands a linked worktree's branch in the main checkout (wired by `index.ts`); unset in a subagent. */
		mergeBranch?: MergeBranch;
		/** Other running Octocode sessions, for `message` and `coordinate list` (wired by `index.ts`); unset in a subagent, which reaches only its parent and teammates. */
		peers?: PeerRoute;
		/** The request budgets of the children this agent started (wired by `index.ts` from the subagents domain); unset in a subagent. */
		budgets?: ChildBudgets;
		beforeLeave?: (reason: string) => Promise<unknown>;
		registerTool?: FeatureSetup["tools"]["register"];
		/** The repository's worktrees with the agents in each, for `coordinate list` (wired by `index.ts` from the worktrees domain). */
		describeWorktrees?: DescribeWorktrees;
		/** The paths a bash command that ran wrote, only those the parse names (not the guesses `shellWrites` also checks); recorded as changes. */
		shellChanges?: (command: string) => Promise<string[]>;
	} = {},
): {
	reservationGate: (event: ToolCallEvent, ctx: FeatureContext) => Promise<GateVerdict | undefined>;
} {
	registerMessageRenderer(api, team);
	registerCoordinateTool(api, team, options);
	registerSendMessageTool(api, team, options.registerTool, options.peers, options.budgets?.hand);
	registerTeamEvents(api, team, options.beforeLeave, options.shellChanges);
	registerRecordedSpend(api, team);
	registerBreakAttribution(api, team);
	registerReadDigest(api, team);
	const markConfined = registerConfinedNote(api);
	const reservationGate = createReservationGate(api, team, options, markConfined);
	return { reservationGate };
}

function registerCoordinateTool(
	api: FeatureSetup,
	team: Team,
	{
		stopAgent,
		mergeAgent,
		mergeBranch,
		peers,
		budgets,
		describeWorktrees,
		registerTool = (tool) => api.tools.register(tool),
	}: {
		stopAgent?: StopAgent | undefined;
		mergeAgent?: MergeAgent | undefined;
		mergeBranch?: MergeBranch | undefined;
		peers?: PeerRoute | undefined;
		budgets?: ChildBudgets | undefined;
		describeWorktrees?: DescribeWorktrees | undefined;
		registerTool?: FeatureSetup["tools"]["register"] | undefined;
	},
): void {
	// `stop` exists only for an agent that can start subagents, which is also the one that joins and leaves by hand: a
	// subagent joins when it starts and leaves when its run ends (`Team.start`, `onAgentSettled`), and would only be refused `stop`.
	const canStop = stopAgent !== undefined;
	// Subagents of every role declare the same actions, so they share one cached tool array; a read-only role's guidelines
	// name only what it may run, and `execute` and the permission gate (`read-only-role.ts`) refuse the rest.
	const actions = canStop
		? (["list", "join", "leave", "lock", "unlock", "stop", "merge", "discard", "grant", "changes"] as const)
		: (["list", "lock", "unlock", "changes"] as const);
	registerTool(
		timedTool({
			name: "coordinate",
			label: "Coordinate",
			promptSnippet: renderPrompt("tools/coordinate/snippet.md"),
			description:
				"List teammates and reserve files (blocks conflicting edits and parsed bash writes; script runs are refused while a peer holds a lock). Worktrees share a team (`· worktree <dir>`); locks, `changes`, scratch are per worktree.",
			promptGuidelines: renderPrompt("tools/coordinate/guidelines.md", { readOnly: readOnlyRole() })
				.split("\n")
				.filter(Boolean),
			parameters: Type.Object({
				action: StringEnum(actions, {
					description:
						"list: team/locks; " +
						(canStop ? "join: set goal; leave: unregister; " : "") +
						"lock: reserve; unlock: release (none: all); " +
						(canStop
							? "stop: kill child; merge: land branch (asks user); discard: drop child change (asks user); grant: add requests; "
							: "") +
						"changes: recent edits",
				}),
				...(canStop
					? {
							id: Type.Optional(Type.String({ description: "stop/merge/discard/grant: its id" })),
							branch: Type.Optional(Type.String({ description: "merge: a linked worktree's branch" })),
							requests: Type.Optional(Type.Integer({ description: "grant: requests to add (positive)" })),
						}
					: {}),
				...(canStop ? { goal: Type.Optional(Type.String({ description: "join: your goal" })) } : {}),
				paths: Type.Optional(
					Type.Array(Type.String(), {
						description: 'lock/unlock: files or "dir/"; changes: only under these',
					}),
				),
				since: Type.Optional(Type.Integer({ description: "changes: minutes back (default 60)" })),
				limit: Type.Optional(Type.Integer({ description: "changes: max files (default 20)" })),
				// The lock note others see.
				reason: Type.Optional(Type.String({ description: "lock: what you will change" })),
			}),
			// Read-only `list` and `changes` run beside other reads; mutating actions serialize safely.
			concurrency: (args) => (args.action === "list" || args.action === "changes" ? "shared" : "exclusive"),
			async execute(_id, input, signal, _onUpdate, ctx) {
				// The schema's optional `id` and `goal` depend on the agent, so Octocode infers them as unknown: this is the one place that names them.
				const params = input as CoordinateParams;
				signal?.throwIfAborted();
				if (readOnlyRole() && params.action !== "list" && params.action !== "changes") {
					throw new Error("Read-only agents may only run `coordinate` `list` or `changes`.");
				}
				const now = Date.now();
				// Writes go through `patiently`: a database another process holds never stalls the screen while they wait.
				if (params.action === "join") {
					const goal = params.goal ? checkGoal(params.goal) : undefined;
					await team.patiently(() => team.join(goal), signal);
				} else if (params.action === "leave") {
					await team.leave();
					return textResult("Left the team.");
				} else if (params.action === "lock") {
					return lockAction(team, ctx, params, signal, now);
				} else if (params.action === "unlock") {
					const released = await team.patiently(() => team.unlock(params.paths), signal);
					return textResult(`Released ${released} reservation(s).`, {
						summary: `Released ${plural(released, "reservation")}`,
					});
				} else if (params.action === "stop") {
					if (!stopAgent)
						throw new Error("Only the agent that started a subagent can stop it, and you have started none.");
					const id = params.id;
					const refused = stopAgent(id?.trim() ?? "", team.id ?? "the coordinator");
					if (refused) throw new Error(refused);
					return textResult(`Stopping ${id}: its process tree is killed and its report arrives as a message.`);
				} else if (params.action === "merge" && params.branch !== undefined) {
					if (!mergeBranch) throw new Error("Only the session in the main checkout can merge a worktree's branch.");
					const result = await mergeBranch(params.branch.trim(), ctx, signal);
					if (!result.ok) throw new Error(result.text);
					return textResult(result.text);
				} else if (params.action === "merge") {
					if (!mergeAgent) throw new Error("Only the agent that started a subagent can merge its work.");
					const id = params.id?.trim();
					if (!id) throw new Error("merge needs the id of an isolated subagent.");
					const result = await mergeAgent(id, ctx, signal);
					if (!result.ok) throw new Error(result.text);
					return textResult(result.text);
				} else if (params.action === "discard") {
					if (!mergeAgent) throw new Error("Only the agent that started a subagent can discard its work.");
					const id = params.id?.trim();
					if (!id) throw new Error("discard needs the id of an isolated subagent.");
					const result = await mergeAgent(id, ctx, signal, true);
					if (!result.ok) throw new Error(result.text);
					return textResult(result.text);
				} else if (params.action === "grant") {
					return grantRequests(team, budgets, params.id, params.requests, signal);
				} else if (params.action === "changes") {
					const requested = Math.max(1, Math.floor(params.since ?? DEFAULT_CHANGES_WINDOW_MIN));
					// Changes older than the retention are gone: search what is kept and say so (describeChanges).
					const minutes = Math.min(requested, EDIT_RETENTION_MINUTES);
					const log = team.editLog();
					const prefixes =
						log &&
						params.paths?.map((entry) =>
							path.relative(log.workspace, resolveToolPath(ctx.cwd, entry)).split(path.sep).join("/"),
						);
					const outside = params.paths?.filter((_entry, at) => prefixes?.[at]?.startsWith(".."));
					if (outside?.length) throw new Error(`changes covers this workspace only; outside it: ${outside.join(", ")}`);
					const changes = log?.changes({ withinMs: minutes * 60_000, ...(prefixes?.length ? { prefixes } : {}) }) ?? [];
					const unattributed = log && (await outsideAgents(log, minutes, prefixes, now));
					const text = describeChanges(
						changes,
						{
							unattributed,
							self: team.id,
							minutes,
							requested,
							limit: Math.max(1, Math.floor(params.limit ?? DEFAULT_CHANGES_LIMIT)),
							paths: params.paths,
						},
						now,
					);
					return textResult(text, {
						summary: changes.length
							? `${plural(changes.length, "file")} changed in ${minutes}m`
							: `No changes in ${minutes}m`,
					});
				}
				const { members, error } = team.snapshot();
				if (error) throw new Error(error);
				const working = members.filter((member) => member.status === "working").length;
				const asks = childAsks(members, team.id, (child, parent, since) => team.asks(child, parent, since));
				const standing = (id: string) => childStanding(budgets, id);
				const details = team.audit.details(members);
				const agents = describeMembers(
					members,
					team.id,
					now,
					asks,
					team.openQuestions(),
					standing,
					team.stalled(),
					details,
					true,
				);
				const queued = budgets?.queued?.() ?? [];
				const waiting = queued.length ? `\n\nQueued children:\n${queued.map((row) => `  ${row}`).join("\n")}` : "";
				const worktrees = await describeWorktrees?.(ctx.cwd, { members: () => members, self: team.id });
				const others = peers ? `\n\n${await peers.list(ctx.cwd)}` : "";
				const caches = budgets?.cache?.(ctx);
				return textResult(
					`${agents}${waiting}${caches ? `\n\n${caches}` : ""}${worktrees ? `\n\n${worktrees}` : ""}${others}`,
					{
						summary: members.length ? `${plural(members.length, "agent")} · ${working} working` : "No agents",
					},
				);
			},
			display(input) {
				const { args } = input;
				const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
				const summary = coordinateSummary(args, paths);
				const stated = isRecord(input.result?.details) && typeof input.result.details.summary === "string";
				return textResultDisplay(
					{
						title: "Coordinate",
						summary,
						kind: "agent",
						...(paths.length ? { locations: paths.map((path) => ({ path })) } : {}),
						blocks: [],
					},
					input,
					stated ? { summary: (input.result!.details as { summary: string }).summary, keepBody: true } : {},
				);
			},
			renderCall(args, theme, context) {
				const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
				return toolHeader(theme, context, "Coordinate", coordinateSummary(args, paths));
			},
			renderResult(result, _options, theme, context) {
				const body = contentText(result.content);
				const summary =
					isRecord(result.details) && typeof result.details.summary === "string"
						? result.details.summary
						: firstLine(body);
				// The agent list and change log stay folded: the summary counts them and ctrl+o shows them.
				return resultBlock(theme, context, {
					summary,
					body: summary === firstLine(body) ? body.split("\n").slice(1).join("\n") : body,
					max: context.isError ? 3 : 0,
					...timingOf(result.details),
				});
			},
		}),
	);
}
