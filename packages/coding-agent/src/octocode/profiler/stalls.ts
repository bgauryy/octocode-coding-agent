import { monitorEventLoopDelay } from "node:perf_hooks";
import type { FeatureSetup } from "../../core/features/index.ts";
import { isStaleSessionError } from "../shared/util.ts";

/** The session entry (`api.session.appendEntry`, never sent to the model) for a window in which the event loop was blocked. */
export const STALL_ENTRY = "octocode-stall";

/** A window whose longest event-loop delay reached this is recorded; shorter delays are not worth a line. */
export const STALL_MS = 200;

/** Sampling interval of the delay histogram: one timer per interval, nothing per token or event. */
const RESOLUTION_MS = 20;

/** What a stall entry holds. `from`..`at` is the window (epoch ms); `during` names the phase that ended it. */
interface StallRecord {
	version: 1;
	from: number;
	at: number;
	/** Longest and 99th-percentile event-loop delay in the window, in milliseconds. */
	maxMs: number;
	p99Ms: number;
	/** `request`, `tool <name>` or `turn`. */
	during: string;
}

const ms = (nanoseconds: number): number => Math.round(nanoseconds / 1e6);

/** Process-wide shared delay monitor: concurrent sessions share one timer and never duplicate the same stall window. */
let sharedHistogram: ReturnType<typeof monitorEventLoopDelay> | undefined;
let activeWatchers = 0;
let sharedSampleFrom = 0;

function acquireSharedMonitor(now: number): void {
	activeWatchers += 1;
	if (activeWatchers > 1) return;
	try {
		sharedHistogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
		sharedHistogram.enable();
		sharedHistogram.reset();
		sharedSampleFrom = now;
	} catch {
		// A runtime without the monitor records no stalls; the run is unaffected.
		sharedHistogram = undefined;
	}
}

function releaseSharedMonitor(): void {
	if (activeWatchers <= 0) return;
	activeWatchers -= 1;
	if (activeWatchers > 0) return;
	sharedHistogram?.disable();
	sharedHistogram = undefined;
}

function sampleSharedMonitor(from: number, during: string): StallRecord | undefined {
	if (!sharedHistogram) return undefined;
	const at = Date.now();
	const maxMs = ms(sharedHistogram.max);
	const p99Ms = ms(sharedHistogram.percentile(99));
	const windowFrom = Math.min(at, Math.max(from, sharedSampleFrom));
	sharedHistogram.reset();
	sharedSampleFrom = at;
	return maxMs >= STALL_MS ? { version: 1, from: windowFrom, at, maxMs, p99Ms, during } : undefined;
}

/**
 * Samples event-loop delay while a run is active (`perf_hooks.monitorEventLoopDelay`) and closes a window at each model
 * response, top-level tool call and run end. A window whose longest delay reached `STALL_MS` becomes a `STALL_ENTRY`
 * entry naming the phase that ended it, so the profiler shows the stall beside the work that was running. Entries are
 * written once the run has ended, off its path: recording never lengthens a run, and an entry never lands between an
 * assistant's tool calls and their results. Concurrent sessions share one process-wide monitor so a stall is never
 * duplicated across lanes, and the monitor is off whenever no session is watching.
 */
export function registerStallRecorder(api: FeatureSetup): void {
	let watching = false;
	let from = 0;
	/** A run is going: a compaction inside it leaves the monitor on for the rest of the run. */
	let inRun = false;
	let pending: StallRecord[] = [];

	const close = (during: string): void => {
		if (!watching) return;
		const record = sampleSharedMonitor(from, during);
		if (record) pending.push(record);
		from = Date.now();
	};
	const flush = (): void => {
		const records = pending;
		pending = [];
		try {
			for (const record of records) api.session.appendEntry(STALL_ENTRY, record);
		} catch (error) {
			// The run's session can be disposed before this immediate fires. Its samples belong only to that session.
			if (!isStaleSessionError(error)) throw error;
		}
	};
	const stop = (): void => {
		if (!watching) return;
		watching = false;
		releaseSharedMonitor();
	};

	const start = (): void => {
		const now = Date.now();
		if (!watching) {
			watching = true;
			acquireSharedMonitor(now);
		} else if (activeWatchers === 1 && sharedHistogram) {
			sharedHistogram.reset();
			sharedSampleFrom = now;
		}
		from = now;
	};

	api.bus.on("agent_start", async () => {
		inRun = true;
		start();
	});
	// A threshold compaction runs after the run ended, outside the window above: watch it on its own.
	api.bus.on("session_before_compact", async () => {
		if (watching) close("turn");
		else start();
	});
	api.bus.on("session_compact", async () => {
		close("compaction");
		if (inRun) return;
		stop();
		if (pending.length > 0) setImmediate(flush);
	});
	api.bus.on("message_end", async (event) => {
		if (event.message.role === "assistant") close("request");
	});
	api.bus.on("tool_execution_end", async (event) => {
		if (!event.parentToolCallId) close(`tool ${event.toolName}`);
	});
	api.bus.on("agent_end", async () => {
		inRun = false;
		close("turn");
		stop();
		// After the run's own end handling: a prompt sent right as the run ends finds the agent idle.
		if (pending.length > 0) setImmediate(flush);
	});
	api.bus.on("session_shutdown", async () => {
		inRun = false;
		stop();
		pending = [];
	});
}
