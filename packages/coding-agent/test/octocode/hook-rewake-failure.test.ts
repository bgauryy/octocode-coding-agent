import { expect, it, vi } from "vitest";

vi.mock("../../src/octocode/wake/senders.ts", () => ({
	sendHookFeedback: () => Promise.reject(new Error("wake refused")),
}));

const { registerBackgroundHooks } = await import("../../src/octocode/hooks/background.ts");
const { fakeHost } = await import("./fake-host.ts");
import { HOOK_SETTINGS } from "./helpers.ts";

it("reports a rewake that could not be sent instead of dropping it", async () => {
	const host = fakeHost(HOOK_SETTINGS);
	const background = registerBackgroundHooks(host.api as never);
	const warnings: string[] = [];
	background.start(
		{
			type: "command",
			command: "x",
			args: [],
			timeoutMs: 1000,
			source: "test",
			async: true,
			asyncRewake: true,
		} as never,
		"Stop",
		async () => ({ code: 2, stdout: "", stderr: "fix it", timedOut: false }) as never,
		(message) => warnings.push(message),
	);
	await vi.waitFor(() => expect(warnings.join("\n")).toContain("wake refused"));
});
