import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionPhaseOf } from "../../../src/octocode/shared/session-phase.ts";
import type { AgentEvent } from "../../../src/octocode/wake/catalog.ts";
import { count, createRig, wakeGateOf, type Rig } from "./rig.ts";

/** While the user is asked something, no wake is delivered; what arrived meanwhile comes once the question closes. */

const rigs: Rig[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const rig of rigs.splice(0)) rig.cleanup();
});

const exit = (job: string): AgentEvent => ({ kind: "job.exit", job, exit: 0, durationMs: 1, startedAt: 0 });
const wake = { triggerTurn: true, deliverAs: "followUp" as const, together: true };

describe("wakes while a dialog waits for the user", () => {
	it("start no turn until the dialog closes", async () => {
		const r = await createRig({ settings: { runtime: { eventWindowSeconds: 0.05 } } });
		rigs.push(r);
		// Only the loop's coalescing window is timed; the rest of the rig runs on real time.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		r.harness.setResponses([r.reply("saw the job"), r.reply("unexpected")]);
		const phase = sessionPhaseOf(r.api);
		phase.setDialog("Which branch?");
		void wakeGateOf(r.api).emit(exit("j1"), { customType: "loop-test", content: "JOB-DONE", display: true }, wake);
		await vi.advanceTimersByTimeAsync(400);
		expect(r.requests).toHaveLength(0);
		phase.setDialog(undefined);
		await vi.advanceTimersByTimeAsync(100);
		vi.useRealTimers();
		await vi.waitFor(() => expect(r.requests).toHaveLength(1));
		expect(count(r.requests[0], "JOB-DONE")).toBe(1);
	}, 15_000);
});
