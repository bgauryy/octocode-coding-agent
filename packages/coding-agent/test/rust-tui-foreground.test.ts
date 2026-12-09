import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import { foregroundOnClient } from "../src/modes/rust-tui/slash-actions.ts";

describe("terminal editors run on the client", () => {
	it("hands the program to the client as a run_foreground request", async () => {
		const sent: TerminalHostFrame[] = [];
		await foregroundOnClient({ send: (frame) => sent.push(frame) })({ command: "nvim", args: ["-d", "a", "b"] });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			type: "ui.request",
			request: { method: "run_foreground", command: "nvim", args: ["-d", "a", "b"] },
		});
	});
});
