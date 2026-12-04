import type { AgentEvent, AgentToolResult } from "../types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

export type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;
