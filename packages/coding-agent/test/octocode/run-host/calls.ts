import type { HostPortName, HostRequest } from "@octocodeai/octocode-contracts/host-ports";
import { type HostPortFrame, HostPortRegistry } from "../../../src/core/rust-core/host-ports.ts";
import { RunHosts } from "../../../src/octocode/subagents/run-host/registry.ts";
import type { RunHost } from "../../../src/octocode/subagents/run-host/index.ts";

export interface Settled {
	chunks: unknown[];
	reply: Extract<HostPortFrame, { type: "host_reply" }>;
}

/** The runtime's side of the channel for tests: calls reach the run hosts through a `HostPortRegistry`, as in the pool. */
export function channel() {
	const registry = new HostPortRegistry();
	const hosts = new RunHosts(registry);
	let next = 0;
	const calls = new Map<string, Promise<Settled>>();
	/** Starts a call and returns its id, a promise of its end, and a way to cancel it. */
	function start<P extends HostPortName>(runId: string, port: P, payload: HostRequest<P>) {
		const callId = `call-${++next}`;
		const chunks: unknown[] = [];
		const settled = new Promise<Settled>((resolve) => {
			const send = (frame: HostPortFrame): boolean => {
				if (frame.type === "host_chunk") chunks.push(frame.payload);
				else resolve({ chunks, reply: frame });
				return true;
			};
			void registry.dispatch({ type: "host_call", callId, runId, port, payload }, send);
		});
		calls.set(callId, settled);
		return { callId, settled, cancel: () => void registry.dispatch({ type: "host_cancel", callId }, () => true) };
	}
	const call = <P extends HostPortName>(runId: string, port: P, payload: HostRequest<P>) =>
		start(runId, port, payload).settled;
	return { registry, hosts, call, start, add: (host: RunHost) => hosts.add(host) };
}

/** The result of a `tool.execute` reply, or a failure that says why there is none. */
export function toolResult(settled: Settled) {
	if (!settled.reply.ok) throw new Error(`tool.execute failed: ${settled.reply.error.message}`);
	return settled.reply.payload as {
		content: Array<{ type: string; text?: string }>;
		isError: boolean;
		details?: unknown;
		terminate?: boolean;
	};
}

export const textOf = (result: ReturnType<typeof toolResult>): string =>
	result.content.map((block) => block.text ?? "").join("\n");
