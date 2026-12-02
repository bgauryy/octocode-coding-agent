import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { channel } from "./calls.ts";
import { hostChild } from "./harness.ts";

const open: Array<{ prepared: PreparedChild; pipe: ReturnType<typeof channel> }> = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pipe.hosts.dispose();
		each.prepared.cleanup();
	}
});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const until = async (condition: () => boolean, ms: number): Promise<boolean> => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return condition();
};

describe("cancelling a tool call", () => {
	it("aborts a running bash call: its process ends and the runtime gets no reply for the cancelled call", async () => {
		const prepared = await prepareChild("implementer", "implementer");
		const child = await hostChild(prepared);
		const pipe = channel();
		pipe.add(child.host);
		open.push({ prepared, pipe });
		const pidFile = path.join(prepared.runIn.cwd, "sleeper.pid");
		const running = pipe.start(child.host.runId, "tool.execute", {
			toolCallId: "b1",
			name: "bash",
			input: { reason: "wait", command: `echo $$ > ${pidFile}; exec sleep 120` },
		});
		let settled = false;
		void running.settled.then(() => (settled = true));
		expect(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", 20_000)).toBe(
			true,
		);
		const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
		expect(alive(pid)).toBe(true);
		running.cancel();
		expect(await until(() => !alive(pid), 10_000)).toBe(true);
		expect(settled).toBe(false);
		expect(pipe.registry.activeCalls).toBe(0);
	}, 60_000);
});
