import { beforeAll, describe, expect, it } from "vitest";
import { jobMessageDisplay } from "../../src/octocode/files/display.ts";
import { initTheme } from "../../src/theme/theme.ts";

describe("background job messages", () => {
	beforeAll(() => initTheme("dark"));
	const log = "~/.octocode/octocodecode/agent/sessions/abc/bash/bash-1-1792877887622.log";
	const fresh = `[exit 1 · 61s · 48,213 lines · 2.1 MB · log: ${log}]\nBackground bash bash-1 failed with exit code 1 after 1m01s: yarn build\n[+48173 earlier lines in the log]\nerror TS2322: nope`;

	const freshDetails = { id: "bash-1", command: "yarn build", how: "failed with exit code 1", ok: false, seconds: 61 };
	it("hide the status header and carry the log path as a block", () => {
		const card = jobMessageDisplay(fresh, freshDetails);
		expect(card).toMatchObject({
			title: "Bash",
			summary: "bash-1: yarn build",
			meta: ["background"],
			outcome: { text: "failed with exit code 1 after 1m01s", tone: "error" },
		});
		const shown = JSON.stringify(card);
		expect(shown).not.toContain("[exit 1");
		expect(card.blocks).toEqual([
			{ type: "text", text: "[+48173 earlier lines in the log]\nerror TS2322: nope", preview: "tail" },
			{ type: "path", text: `log: ${log}`, label: "log", path: log },
		]);
	});

	it("draw a report without a log, with its output as a block", () => {
		const report = "Background bash bash-9 finished after 4m: sleep 240\ndone";
		const details = { id: "bash-9", command: "sleep 240", how: "finished", ok: true, seconds: 240 };
		const card = jobMessageDisplay(report, details);
		expect(card.outcome).toEqual({ text: "finished after 4m" });
		expect(card.blocks).toEqual([{ type: "text", text: "done", preview: "tail" }]);
	});

	it("draw a stopped job as interrupted and unparseable text as a failure without throwing", () => {
		const stopped = jobMessageDisplay(
			"[stopped (user) · 5s · 1 line · 3 B · log: ~/l.log]\nBackground bash bash-4 stopped (user) after 5s: sleep 100\nx",
			{ id: "bash-4", command: "sleep 100", how: "stopped (user)", ok: false, interrupted: true, seconds: 5 },
		);
		expect(stopped.summary).toBe("bash-4: sleep 100");
		expect(stopped.outcome).toEqual({ text: "stopped (user) after 5s", tone: "error", stopped: true });
		const bare = jobMessageDisplay("something else\nline two");
		expect(bare.summary).toBe("something else");
		expect(bare.outcome).toMatchObject({ text: "something else", tone: "error" });
	});
});
