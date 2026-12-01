import type { Usage } from "@octocodeai/octocode-ai";
import type { RustModelEndpointConfig, RustTokenUsage, RustToolDeclaration } from "../../../core/rust-core/client.ts";
import type { ReportStatus } from "../../native/prompts/report.ts";
import { emptyUsage } from "../../shared/util.ts";
import type { SubagentOutcome } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";
import type { PooledToolCall, PooledToolDecision } from "./gate-bridge.ts";

/** Waits `ms` between two starts; a stop (`signal`) must end the wait at once. */
export type StartupPause = (ms: number, signal: AbortSignal | undefined) => Promise<void>;

type ConcreteSubagentEngine = "rust-pool" | "node-pool" | "process";

/** Strategy contract implemented by `RpcProcessExecutor`, `RustPoolExecutor`, and `NodePoolExecutor`. */
export interface SubagentExecutor {
	readonly kind: ConcreteSubagentEngine;
	available?(): boolean;
	execute(run: ChildRun, wait?: StartupPause): Promise<SubagentOutcome>;
	close?(): Promise<void> | void;
}

export interface PoolGateAskFrame {
	readonly type: "gate_ask";
	readonly requestId: string;
	readonly runId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: Record<string, unknown>;
	readonly executeOnHost: boolean;
}

export type PoolEventFrame =
	| {
			readonly type: "ready";
			readonly pid: number;
			readonly maxConcurrency: number;
			readonly shellConcurrency: number;
	  }
	| { readonly type: "pong"; readonly id: string; readonly activeRuns: number }
	| {
			readonly type: "progress";
			readonly runId: string;
			readonly phase: "requesting" | "responding" | "tool_start" | "tool_end" | "denied";
			readonly detail?: string;
			readonly toolName?: string;
			readonly usage?: RustTokenUsage;
	  }
	| { readonly type: "transcript_turn"; readonly runId: string; readonly message: Record<string, unknown> }
	| PoolGateAskFrame
	| {
			readonly type: "run_settled";
			readonly runId: string;
			readonly text: string;
			readonly outcome?: string;
			readonly usage: RustTokenUsage;
			readonly error?: string;
			readonly requests: number;
			readonly exposed: boolean;
			readonly cancelled: boolean;
			readonly sessionFile?: string;
	  };

interface RustPoolRunInputs {
	readonly endpoint: RustModelEndpointConfig;
	readonly systemPrompt: string;
	readonly tools?: readonly RustToolDeclaration[];
	readonly maxRequests?: number;
}

export interface RustPoolExecutorOptions {
	readonly binaryPath?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly maxConcurrency?: number;
	readonly shellConcurrency?: number;
	readonly resolveRunInputs?: (run: ChildRun) => Promise<RustPoolRunInputs | undefined> | RustPoolRunInputs | undefined;
	readonly executeHostTool?: (
		run: ChildRun,
		call: { readonly toolCallId: string; readonly toolName: string; readonly input: Record<string, unknown> },
	) => Promise<{ readonly content: string; readonly isError?: boolean; readonly exposed?: boolean }>;
	readonly planModeRefusal?: (run: ChildRun, call: PooledToolCall) => string | undefined;
	readonly hostGate?: (
		run: ChildRun,
		call: PooledToolCall,
	) => Promise<PooledToolDecision | undefined> | PooledToolDecision | undefined;
}

export function toUsage(raw: RustTokenUsage | undefined): Usage {
	if (!raw) return emptyUsage();
	return {
		input: raw.input,
		output: raw.output,
		cacheRead: raw.cacheRead,
		cacheWrite: raw.cacheWrite,
		totalTokens: raw.totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function asReportStatus(value: string | undefined): ReportStatus | undefined {
	if (value === "done" || value === "blocked" || value === "failed" || value === "partial") {
		return value;
	}
	return undefined;
}
