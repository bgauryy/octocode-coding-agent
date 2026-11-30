import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterAll, afterEach, expect, it } from "vitest";
import { LOOP_HALT_AT } from "../../src/octocode/loop-guard.ts";
import { nativeCall } from "./e2e-calls.ts";
import { disposeSessions, headless, restoreEnv, say } from "./e2e-headless.ts";

/**
 * A parent that delegates the same task again and again while every attempt fails: the loop guard ends that run as it
 * ends any other repeated failing call. Only the model provider is faked.
 */
afterEach(disposeSessions);
afterAll(restoreEnv);

const spawn = () =>
	fauxAssistantMessage(
		[nativeCall("agent", { goal: "Fix the bug", task: "Fix the failing test in app.ts.", profile: "no-such-profile" })],
		{ stopReason: "toolUse" },
	);

it("stops a parent that re-spawns the same failing task", async () => {
	const { run, session } = await headless({ env: { OCTOCODE_PERMISSION: "full" } });
	const replies = [...Array.from({ length: LOOP_HALT_AT + 4 }, () => spawn), say("gave up")];
	const turns = await run("Fix the failing test with a subagent", replies);
	// Every attempt failed: the guard is what stopped the run, before the scripted model ran out of attempts.
	const results = turns.flat().filter((result) => result.toolName === "agent");
	expect(results.length).toBeGreaterThan(0);
	expect(results.every((result) => result.isError)).toBe(true);
	expect(session.lastRunOutcome?.errorMessage).toBe("Stopped by the loop guard.");
	expect(turns.length).toBeLessThan(replies.length);
});
