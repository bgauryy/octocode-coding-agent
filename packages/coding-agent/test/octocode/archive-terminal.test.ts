import { describe, expect, it } from "vitest";
import { registerArchiveTool } from "../../src/octocode/native/tools/archive/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

async function terminal(terminalDiagnostics?: () => Promise<string[]> | string[]) {
	const fake = fakeHost();
	registerArchiveTool(fake.api);
	const ctx = fakeCtx({ cwd: process.cwd() });
	ctx.ui.terminalDiagnostics = terminalDiagnostics;
	return fake.tools
		.get("archive")
		.execute("t1", { reason: "the UI lags", op: "list", source: "terminal" }, undefined, undefined, ctx);
}

describe("archive tool, source terminal", () => {
	it("returns the live renderer's diagnostic lines (sync)", async () => {
		const result = await terminal(() => ["Mode: fullscreen", "Frames submitted: 12"]);
		expect(result.content[0].text).toBe("Mode: fullscreen\nFrames submitted: 12");
	});

	it("returns the live renderer's diagnostic lines (async)", async () => {
		const result = await terminal(async () => [
			"renderer=octocode-tui screen=120x40 mode=alt color=truecolor glyphs=unicode",
			"timing: redraws=4 frame_ms_last=1.20 frame_ms_p50=1.00 frame_ms_p95=2.50",
		]);
		expect(result.content[0].text).toBe(
			"renderer=octocode-tui screen=120x40 mode=alt color=truecolor glyphs=unicode\n" +
				"timing: redraws=4 frame_ms_last=1.20 frame_ms_p50=1.00 frame_ms_p95=2.50",
		);
	});

	it("says why when the session has no terminal renderer", async () => {
		await expect(terminal()).rejects.toThrow(/no terminal renderer/);
	});

	it("declares shared concurrency because archive is read-only", () => {
		const fake = fakeHost();
		registerArchiveTool(fake.api);
		const tool = fake.tools.get("archive");
		expect(tool.concurrency?.({ reason: "inspect", op: "list" })).toBe("shared");
	});
});
