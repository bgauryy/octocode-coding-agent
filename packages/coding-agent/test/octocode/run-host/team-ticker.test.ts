import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { childHost } from "./harness.ts";

const prepared: PreparedChild[] = [];
// Only the shared clock's interval and the dates its due times read are faked, so the host itself runs on real timers.
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
	vi.useRealTimers();
	for (const each of prepared.splice(0)) each.cleanup();
});

it("a disposed child session leaves no team beat behind", async () => {
	const child = await prepareChild("implementer", "implementer");
	prepared.push(child);
	const hosted = await childHost(child);
	const seen: unknown[] = [];
	const listener = (reason: unknown) => seen.push(reason);
	process.on("unhandledRejection", listener);
	try {
		await hosted.host.dispose();
		// The shared clock beats once a second: three seconds hold at least two beats.
		vi.advanceTimersByTime(3_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
	} finally {
		process.off("unhandledRejection", listener);
	}
	const fromTeam = seen
		.map((error) => String((error as Error).stack))
		.filter((text) => text.includes("/octocode/team/"));
	expect(fromTeam).toEqual([]);
}, 60_000);
