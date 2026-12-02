import { describe, expect, it, vi } from "vitest";
import { HostPortRegistry } from "../../../src/core/rust-core/host-ports.ts";
import type { RunHost } from "../../../src/octocode/subagents/run-host/index.ts";
import { RunHosts } from "../../../src/octocode/subagents/run-host/registry.ts";
import { channel } from "./calls.ts";

/** A run host that answers every tool call with its own name, so a call that reached the wrong run shows. */
function fakeHost(runId: string, dispose = vi.fn(async () => undefined)): RunHost {
	return {
		runId,
		handlers: {
			"tool.execute": async () => ({ content: [{ type: "text", text: runId }], isError: false }),
			"model.stream": async () => {
				throw new Error("not used");
			},
		},
		dispose,
	} as unknown as RunHost;
}

describe("run hosts on the host port registry", () => {
	it("routes a call to the host of its run, and fails a call for a run no host serves", async () => {
		const pipe = channel();
		pipe.add(fakeHost("run-a"));
		pipe.add(fakeHost("run-b"));
		const call = (runId: string) => pipe.call(runId, "tool.execute", { toolCallId: "t", name: "x", input: {} });
		const [a, b, none] = await Promise.all([call("run-a"), call("run-b"), call("run-none")]);
		expect(a.reply).toMatchObject({ ok: true, payload: { content: [{ text: "run-a" }] } });
		expect(b.reply).toMatchObject({ ok: true, payload: { content: [{ text: "run-b" }] } });
		expect(none.reply.ok).toBe(false);
		await pipe.hosts.dispose();
	});

	it("serves one host per run, and removing a run disposes its host and stops serving it", async () => {
		const pipe = channel();
		const dispose = vi.fn(async () => undefined);
		pipe.add(fakeHost("run-a", dispose));
		expect(() => pipe.add(fakeHost("run-a"))).toThrow();
		await pipe.hosts.remove("run-a");
		expect(dispose).toHaveBeenCalledTimes(1);
		const after = await pipe.call("run-a", "tool.execute", { toolCallId: "t", name: "x", input: {} });
		expect(after.reply.ok).toBe(false);
		await pipe.hosts.dispose();
	});

	it("releasing the hosts frees the ports for another set", async () => {
		const registry = new HostPortRegistry();
		const first = new RunHosts(registry);
		await first.dispose();
		const second = new RunHosts(registry);
		await second.dispose();
	});
});
