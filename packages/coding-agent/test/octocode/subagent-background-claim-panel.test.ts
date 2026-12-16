import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as NativeConfig from "../../src/config.ts";
import { AgentsView } from "../../src/octocode/team/panel.ts";
import { setup, useScriptedChild } from "./subagent-tool-harness.ts";

vi.mock("../../src/config.ts", async (original) => ({
	...(await original<typeof NativeConfig>()),
	getCliInvocation: () => ({ command: process.execPath, prefix: [process.argv[1]] }),
}));

useScriptedChild();

describe("claiming a background run", () => {
	let s: ReturnType<typeof setup>;
	beforeEach(() => {
		s = setup();
	});

	it("never lists the run as foreground work, not even for the moment between its claim and its start", async () => {
		const foreground: string[][] = [];
		const original = AgentsView.prototype.setForeground;
		const spy = vi.spyOn(AgentsView.prototype, "setForeground").mockImplementation(function (this: AgentsView, names) {
			foreground.push([...names]);
			return original.call(this, names);
		});
		try {
			const started = await s.run({ task: "report from the background", background: true });
			await s.control.settle();
			expect(started.details.status).toBe("background");
			expect(foreground.flat()).not.toContain(started.details.id);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);
});
