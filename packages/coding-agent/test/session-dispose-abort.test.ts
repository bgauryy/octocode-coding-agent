import { expect, it, vi } from "vitest";
import {
	checkSessionDispatch,
	PromptDispatchCancelled,
	trackSessionDispatch,
} from "../src/core/agent-session/dispatch.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

it("cancels pending preflight and remaining work even if an earlier abort hook throws", async () => {
	const env = await createBridgeRuntime();
	const session = env.runtime.session;
	const gate = Promise.withResolvers<void>();
	const pending = trackSessionDispatch(
		session,
		async () => {
			await gate.promise;
			checkSessionDispatch(session);
		},
		() => {},
	);
	try {
		vi.spyOn(session, "abortRetry").mockImplementationOnce(() => {
			throw new Error("retry teardown");
		});
		const bash = vi.spyOn(session, "abortBash");
		const agent = vi.spyOn(session.agent, "abort");
		session.dispose();
		gate.resolve();
		expect(bash).toHaveBeenCalled();
		expect(agent).toHaveBeenCalled();
		await expect(pending).rejects.toBeInstanceOf(PromptDispatchCancelled);
	} finally {
		gate.resolve();
		await Promise.allSettled([pending]);
		vi.restoreAllMocks();
		await env.cleanup();
	}
});
