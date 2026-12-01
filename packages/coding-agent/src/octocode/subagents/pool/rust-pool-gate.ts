import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { ChildRun } from "../process/run-phase.ts";
import type { ChildGateBridge } from "./gate-bridge.ts";
import type { PoolGateAskFrame, RustPoolExecutorOptions } from "./rust-pool-types.ts";

/** Authorizes and optionally executes on the host a `gate_ask` tool call for an active pooled subagent. */
export async function handlePoolGateAsk(options: {
	ask: PoolGateAskFrame;
	active: { readonly run: ChildRun; readonly bridge: ChildGateBridge; lastActivityAt: number } | undefined;
	executeHostTool: RustPoolExecutorOptions["executeHostTool"];
	send: (payload: Record<string, unknown>) => boolean;
}): Promise<void> {
	const { ask, active, executeHostTool, send } = options;
	if (!active) {
		send({
			type: "gate_reply",
			requestId: ask.requestId,
			allowed: false,
			reason: "Subagent run is no longer active.",
		});
		return;
	}
	active.lastActivityAt = Date.now();
	const verdict = await active.bridge.authorizeToolCall({
		toolCallId: ask.toolCallId,
		toolName: ask.toolName,
		input: ask.input,
	});
	if (!verdict.allowed) {
		send({
			type: "gate_reply",
			requestId: ask.requestId,
			allowed: false,
			...(verdict.reason ? { reason: verdict.reason } : {}),
		});
		return;
	}
	if (ask.executeOnHost && executeHostTool) {
		try {
			const hostRes = await executeHostTool(active.run, {
				toolCallId: ask.toolCallId,
				toolName: ask.toolName,
				input: ask.input,
			});
			if (hostRes.exposed) active.bridge.markExposed();
			send({
				type: "gate_reply",
				requestId: ask.requestId,
				allowed: true,
				result: {
					content: hostRes.content,
					isError: Boolean(hostRes.isError),
					exposed: Boolean(hostRes.exposed),
				},
			});
		} catch (error) {
			send({
				type: "gate_reply",
				requestId: ask.requestId,
				allowed: true,
				result: {
					content: errorMessage(error),
					isError: true,
					exposed: false,
				},
			});
		}
		return;
	}
	send({
		type: "gate_reply",
		requestId: ask.requestId,
		allowed: true,
	});
}
