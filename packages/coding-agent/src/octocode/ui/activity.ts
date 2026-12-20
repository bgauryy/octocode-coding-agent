import { animationClock } from "@octocodeai/octocode-tui";
import { getApplicationPortForSession, onApplicationPortOpened } from "../../core/application/index.ts";
import { DeltaCursor, type FeatureSetup, type FeatureContext, sampled } from "../../core/features/index.ts";
import { beginRun, resetRun, settleRun } from "../../utils/run-clock.ts";
import { dialogsWaiting, onDialogsChange, promptTitle } from "../shared/locks.ts";
import { isStaleSessionError } from "../shared/util.ts";
import { Activity } from "./activity-model.ts";

/**
 * Feed `Activity` from Octocode's events. `onChange` hears the line without elapsed time whenever it changes (the team panel
 * shows it to the parent and teammates). The TUI shows the activity detail; its working indicator counts the run's
 * elapsed time from the clock started here. Settlement clears the display.
 */
interface ActivityControl {
	activity: Activity;
	/** The gate pipeline (src/index.ts) reports a call's `tool_call` checks starting and ending. */
	checking(id: string, active: boolean): void;
	/** A call the permission check let through (`onAction` of the permission state). */
	consequential(action: string, what: string, warn: boolean): void;
}

/** Whether `ctx` still belongs to a live session: its getters throw once the runner is invalidated. */
function isLive(ctx: FeatureContext): boolean {
	try {
		void ctx.hasUI;
		return true;
	} catch (error) {
		if (isStaleSessionError(error)) return false;
		throw error;
	}
}

/** A terminal shows the working line: the TUI, or a terminal client in another process. */
const drawsWorkingLine = (ctx: FeatureContext): boolean =>
	ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "terminal-client");

export function registerActivity(
	api: FeatureSetup,
	options: { onChange?: (line: string | undefined) => void; workingLine: boolean },
): ActivityControl {
	const activity = new Activity();
	let ctx: FeatureContext | undefined;
	let shown: string | undefined;
	let reported: string | undefined;
	let betweenAttempts = false;
	let compacting = false;
	let nativeWaiting = false;
	/** Repaints when interactions queue behind an open dialog; held per session. */
	let unsubscribe: (() => void) | undefined;
	let stopPort: (() => void) | undefined;
	/** Unsubscribes the 1 s elapsed-time tick from the shared animation clock. */
	let heartbeat: (() => void) | undefined;
	const clearHeartbeat = () => {
		heartbeat?.();
		heartbeat = undefined;
	};
	const bindPort = (sessionId: string | undefined) => {
		stopPort?.();
		stopPort = undefined;
		nativeWaiting = false;
		if (!sessionId) return;
		let retrying = false;
		let summarizing = false;
		let cooling = false;
		const syncWait = () => {
			const nextWait = retrying || summarizing || cooling;
			if (nativeWaiting && !nextWait && activity.ticking()) activity.messageDone(Date.now());
			nativeWaiting = nextWait;
		};
		let stopNative: (() => void) | undefined;
		const attach = () => {
			stopNative?.();
			stopNative = getApplicationPortForSession(sessionId)?.subscribeNative?.((event) => {
				switch (event.type) {
					case "auto_retry_start":
						retrying = true;
						break;
					case "auto_retry_end":
						retrying = false;
						break;
					case "compaction_start":
					case "summarization_retry_scheduled":
						summarizing = true;
						break;
					case "compaction_end":
						if (!event.willRetry) summarizing = false;
						break;
					case "summarization_retry_finished":
						summarizing = false;
						break;
					case "model_wait":
						cooling = event.cooldown !== undefined;
						break;
					default:
						return;
				}
				syncWait();
				paint();
			});
		};
		const stopOpen = onApplicationPortOpened((handle) => {
			if (handle.sessionId === sessionId) attach();
		});
		attach();
		stopPort = () => {
			stopOpen();
			stopNative?.();
		};
	};

	const paint = () => {
		// The queue is process-wide: a session disposed without `session_shutdown` leaves this listener with a stale ctx.
		if (ctx && !isLive(ctx)) {
			clearHeartbeat();
			stopPort?.();
			unsubscribe?.();
			[stopPort, unsubscribe, ctx] = [undefined, undefined, undefined];
			return;
		}
		const line = activity.describe(dialogsWaiting());
		if (line !== reported) {
			reported = line;
			options.onChange?.(line);
		}
		// Only a terminal draws a working line (its indicator counts the run's time itself): the TUI, or a terminal client
		// through `setWorkingMessage`. RPC's setWorkingMessage is a no-op.
		if (!options.workingLine || !ctx || !drawsWorkingLine(ctx)) return;
		let working = activity.ticking() ? activity.working(dialogsWaiting()) : undefined;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		const portStatus = sessionId ? getApplicationPortForSession(sessionId)?.stateSource.getState().status : undefined;
		const paused =
			betweenAttempts || compacting || nativeWaiting || portStatus === "retrying" || portStatus === "compacting";
		const silence = paused ? undefined : activity.modelSilenceMs(Date.now());
		if (working && silence !== undefined && silence >= 30_000)
			working += ` · no model event for ${Math.floor(silence / 1000)}s`;
		if (working !== shown) {
			shown = working;
			try {
				ctx.ui.setWorkingMessage(working);
			} catch {
				// The session was replaced.
			}
		}
	};
	const stop = () => {
		betweenAttempts = false;
		compacting = false;
		nativeWaiting = false;
		clearHeartbeat();
		activity.end();
		paint();
	};

	api.bus.on("session_start", async (_event, next) => {
		ctx = next;
		shown = undefined;
		bindPort(next.sessionManager?.getSessionId?.());
		unsubscribe?.();
		unsubscribe = onDialogsChange(paint);
		if (options.workingLine) resetRun();
		stop();
	});
	api.bus.on("session_shutdown", async () => {
		bindPort(undefined);
		unsubscribe?.();
		unsubscribe = undefined;
		if (options.workingLine) resetRun();
		stop();
		ctx = undefined;
	});
	api.bus.on("agent_start", async (_event, next) => {
		ctx = next;
		betweenAttempts = false;
		const now = Date.now();
		activity.start(now);
		clearHeartbeat();
		if (options.workingLine && drawsWorkingLine(next)) {
			heartbeat = animationClock.subscribe(() => paint(), { everyMs: 1000, kind: "info" });
		}
		if (options.workingLine) beginRun(now);
		paint();
	});
	api.bus.on("agent_end", async () => {
		if (!activity.ticking()) return;
		betweenAttempts = true;
		paint();
	});
	api.bus.on("session_before_compact", async () => {
		compacting = true;
		if (activity.ticking()) paint();
	});
	const endCompacting = () => {
		if (!compacting) return;
		compacting = false;
		if (activity.ticking()) {
			activity.messageDone(Date.now());
			paint();
		}
	};
	api.bus.on("session_compact", async () => endCompacting());
	api.bus.on("session_compact_failed", async () => endCompacting());
	// Sampled: the thinking text it has not seen comes from the message, not from the update's own delta.
	const thinking = new DeltaCursor();
	api.bus.on("message_start", async () => thinking.reset());
	api.bus.on(
		"message_update",
		sampled(async (event) => {
			if (event.message.role !== "assistant" || !activity.ticking()) return;
			const update = event.assistantMessageEvent;
			const fresh = update.type === "thinking_delta" ? thinking.take(event) : undefined;
			if (activity.stream(update.type, Date.now(), fresh)) paint();
		}),
	);
	api.bus.on("message_end", async (event) => {
		if (!activity.ticking()) return;
		if (event.message.role === "assistant") activity.messageDone(Date.now());
		paint();
	});
	api.bus.on("tool_execution_start", async (event) => {
		if (event.parentToolCallId) return;
		activity.toolStart(event.toolCallId, event.toolName, event.args, Date.now());
		paint();
	});
	api.bus.on("tool_execution_end", async (event) => {
		if (event.parentToolCallId) return;
		activity.toolEnd(event.toolCallId, Date.now());
		paint();
	});
	// A dialog over another (an input after "type my own") is one wait: the line shows the outer one until it closes.
	api.bus.on("ui_prompt_start", async (event) => {
		activity.promptStart(promptTitle(event), Date.now(), event.id);
		paint();
	});
	api.bus.on("ui_prompt_end", async (event) => {
		activity.promptEnd(event.id);
		paint();
	});
	api.bus.on("agent_settled", async (event, next) => {
		// A queued message continues the run: the working line resumes on the same clock.
		if (options.workingLine) settleRun(Date.now(), event.willContinue ?? (next.hasPendingMessages() && !event.aborted));
		stop();
	});
	return {
		activity,
		consequential: (action, what, warn) => {
			activity.consequential(action, what, warn, Date.now());
			paint();
		},
		checking: (id, active) => {
			activity.checking(id, active, Date.now());
			paint();
		},
	};
}
