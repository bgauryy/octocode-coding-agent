import path from "node:path";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { FeatureContext, FeatureSetup } from "../../core/features/index.ts";
import { renderPrompt } from "../../core/prompt-template.ts";
import { monitorLedgerOf } from "../monitor/ledger.ts";
import { workspacePaths } from "../shared/home.ts";
import { contentText } from "../shared/util.ts";
import { debugEnabled } from "./flag.ts";
import { type ReflectEntry, ReflectLog } from "./reflect.ts";

/** The debug log's file name inside the workspace's state folder. */
const REFLECT_FILE = "REFLECT.md";

/** A notice this soon after a monitor finding with evidence is taken to be that finding's notice. */
const EVIDENCE_WINDOW_MS = 5_000;

export interface DebugOptions {
	/** A subagent logs like the main session but gets no prompt section: the section is the main agent's. */
	isSubagent: boolean;
	now?: () => number;
}

/** The debug log of the workspace at `cwd`, in its state folder. */
export function reflectFile(cwd: string): string {
	return path.join(workspacePaths(cwd).dir, REFLECT_FILE);
}

/** A bash result that is the command's own outcome (`[exit N`, `[timed out`, `[aborted`): the agent's result, not a harness fault. */
const COMMAND_OUTCOME = /^\[(?:exit \d+|timed out|aborted)\b/i;

/** Monitor rules that report by design, on a schedule, not a problem of the harness. */
const ROUTINE_RULES: ReadonlySet<string> = new Set(["check-in"]);

const firstLine = (text: string) =>
	text
		.split("\n")
		.find((line) => line.trim())
		?.trim() ?? "";

/**
 * Debug mode, registered only when `debugEnabled()`: the main session's prompt gains the `debug` section, and every
 * user-visible warning or error notice (`ui_notice`, the one event each shown notice fires), failed tool call and
 * monitor finding (the session's monitor ledger) is appended to `REFLECT.md` with a probable cause and fix hint.
 */
export function registerDebugRun(api: FeatureSetup, options: DebugOptions & { env?: NodeJS.ProcessEnv }): void {
	if (debugEnabled(options.env)) registerDebug(api, options);
}

function registerDebug(api: FeatureSetup, options: DebugOptions): void {
	const now = options.now ?? Date.now;
	let log: ReflectLog | undefined;
	let session = "";
	let broken = false;
	let recent: { evidence: string; at: number } | undefined;

	const write = (entry: ReflectEntry, ctx?: FeatureContext) => {
		if (!log || broken) return;
		try {
			log.append(entry);
		} catch (error) {
			// One notice, then quiet: the notice itself would fail to log again.
			broken = true;
			if (ctx?.hasUI) ctx.ui.notify(`The debug log ${log.file} cannot be written: ${errorMessage(error)}`, "warning");
		}
	};

	api.bus.on("session_start", async (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const file = reflectFile(ctx.cwd);
		// A reload or resume of the same session keeps what it logged; a new session may log the same problems again.
		if (log?.file === file && id === session) return;
		log = new ReflectLog(file, { now });
		session = id;
		broken = false;
		recent = undefined;
	});

	if (!options.isSubagent) {
		api.bus.on("before_agent_start", async (event, ctx) => {
			event.systemPromptOptions.sections.debug = renderPrompt("sections/debug.md", { file: reflectFile(ctx.cwd) });
			return undefined;
		});
	}

	api.bus.on("ui_notice", async (event, ctx) => {
		if (event.level === "info") return;
		const evidence = recent && now() - recent.at <= EVIDENCE_WINDOW_MS ? recent.evidence : undefined;
		write(
			{
				kind: "notice",
				level: event.level,
				message: event.message,
				source: `notice, session ${session}`,
				...(evidence ? { evidence } : {}),
			},
			ctx,
		);
	});

	api.bus.on("tool_execution_end", async (event, ctx) => {
		if (!event.isError) return;
		const text = contentText((event.result as { content?: unknown } | undefined)?.content);
		if (event.toolName === "bash" && COMMAND_OUTCOME.test(text.trimStart())) return;
		write(
			{
				kind: "tool",
				level: "error",
				message: `${event.toolName} failed: ${firstLine(text) || "no error text"}`,
				source: `tool ${event.toolName} (call ${event.toolCallId}), session ${session}`,
				...(text ? { evidence: text } : {}),
			},
			ctx,
		);
	});

	monitorLedgerOf(api).subscribe((alert) => {
		if (ROUTINE_RULES.has(alert.rule)) return;
		if (alert.evidence) recent = { evidence: alert.evidence, at: now() };
		const reading = `value ${alert.value}, threshold ${alert.threshold}${alert.delivered ? "" : ", not delivered"}`;
		write({
			kind: "monitor",
			level: "warning",
			message: `${alert.rule}: ${alert.subject ?? "over its threshold"}`,
			source: `monitor rule ${alert.rule}, session ${session}`,
			evidence: [reading, alert.sample, alert.evidence].filter(Boolean).join("; "),
		});
	});
}
