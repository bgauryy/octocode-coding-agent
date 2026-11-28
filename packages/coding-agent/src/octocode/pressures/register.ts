import type { FeatureSetup } from "../../core/features/index.ts";
import { recordProblem } from "../../core/diagnostics-log.ts";
import { workspaceDb } from "../../storage/workspace-database.ts";
import type { Team } from "../team/session.ts";
import { BacklogStore } from "../backlog/store.ts";
import { findErrors } from "../history/errors.ts";
import { historyScope } from "../history/transcripts.ts";
import { renderPrompt } from "../../core/prompt-template.ts";
import { SIGNATURE_EVIDENCE } from "../backlog/signature.ts";
import { HARNESS_TAG, registerHarnessWatch } from "../monitor/attention/harness.ts";
import { PressureSession, pressureModeOf } from "../monitor/attention/pressure.ts";
import { registerStuckWatch } from "../monitor/attention/stuck.ts";
import { monitorLedgerOf } from "../monitor/ledger.ts";

export interface PressureOptions {
	isSubagent: boolean;
	/** The team: its id names a subagent, and `send` reaches its parent. */
	team: Pick<Team, "id" | "send">;
	/** The loop guard's call identity: undefined for a call that is no event (exempt tools, waiting commands). */
	callKey: (tool: string, args: unknown) => string | undefined;
}

/**
 * The pressure rules of a session (`monitor/attention/pressure.ts`), wired to the backlog, the transcripts and the team: recurring tool errors (a main session, from the
 * workspace's transcripts) and the stuck watch (every session). They share one `PressureSession`, built when the session
 * starts: its notice cap and the workspace's episodes. Each rule's mode is read from `monitor.pressures` at every use.
 */
export function registerPressures(api: FeatureSetup, options: PressureOptions): void {
	let current: { session: PressureSession; store: BacklogStore; cwd: string; workspaceId: string } | undefined;
	api.bus.on("session_start", (_event, ctx) => {
		current = undefined;
		try {
			const { agent, workspace } = workspaceDb(ctx.cwd);
			const store = new BacklogStore(() => agent, workspace.id);
			const session = new PressureSession({
				workspaceId: workspace.id,
				sessionId: ctx.sessionManager.getSessionId(),
				db: () => store.agent.db,
				mode: (id) => pressureModeOf(api.settings.get(), id),
				ledger: monitorLedgerOf(api),
			});
			current = { session, store, cwd: ctx.cwd, workspaceId: workspace.id };
		} catch (error) {
			void recordProblem("monitor:pressures", error);
		}
	});
	registerStuckWatch(api, {
		callKey: options.callKey,
		session: () => current?.session,
		agentId: () => (options.isSubagent ? options.team.id : undefined),
		// A subagent's second stuck streak goes to its parent; a main session's to the user.
		escalate: (text, ctx) => {
			if (options.isSubagent) void options.team.send("parent", text, { from: options.team.id });
			else if (ctx.hasUI) ctx.ui.notify(text, "warning");
		},
	});
	if (options.isSubagent) return;
	registerHarnessWatch(
		api,
		() => {
			if (!current) return undefined;
			const { session, store, cwd } = current;
			return {
				session,
				scan: (since) => findErrors(historyScope(cwd), { since }),
				hasItem: (tag) => store.list({ tags: [tag] }).total > 0,
				propose: (error) =>
					store.add({
						title: renderPrompt("notices/monitor/pressure-errors-title.md", { signature: error.signature }).trim(),
						goal: renderPrompt("notices/monitor/pressure-errors-goal.md", {
							tool: error.tool,
							signature: error.signature,
						}).trim(),
						why: renderPrompt("notices/monitor/pressure-errors-why.md", {
							count: error.count,
							sessions: error.sessions,
						}).trim(),
						evidence: [`${SIGNATURE_EVIDENCE}${error.signature}`],
						tags: [HARNESS_TAG, error.tag],
						state: "backlog",
						createdBy: "octocode-monitor",
					}).ref,
			};
		},
		(error) => void recordProblem("monitor:recurring-errors", error),
	);
}
