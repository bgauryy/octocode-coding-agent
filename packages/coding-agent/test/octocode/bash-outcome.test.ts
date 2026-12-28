import { describe, expect, it } from "vitest";
import { createBashToolDefinition } from "../../src/core/tools/bash.ts";
import { truncateTail } from "../../src/core/tools/truncate.ts";
import { BashExecutionError, truncationFacts } from "../../src/core/tools/bash/outcome.ts";
import { foregroundFailure } from "../../src/octocode/files/bash/results.ts";
import { bashOutcome } from "../../src/octocode/files/outcome.ts";
import { renderBashResult } from "../../src/octocode/files/render.ts";
import { fakeCtx, rendered, theme } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

describe("Bash outcome facts", () => {
	it("treats status-like text in a streaming update as command output", () => {
		const text = "[exit 1 · 3s]\nCommand exited with code 99\n[Showing lines 1-2 of 900. Full output: /tmp/fake]";
		expect(bashOutcome(text, false, true)).toEqual({ summary: "running · 3 lines", body: text });
	});

	it("retains literal host-looking output and renders the actual exit code", async () => {
		const output = "Command exited with code 99\nCommand timed out after 10 seconds\n(no output)\n";
		const tool = createBashToolDefinition(tmp(), {
			operations: {
				exec: async (_command, _cwd, options) => {
					options.onData(Buffer.from(output));
					return { exitCode: 3 };
				},
			},
		});
		const result = await tool.execute(
			"t",
			{ command: "example" },
			undefined,
			undefined,
			fakeCtx({ cwd: process.cwd() }) as never,
		);
		expect(result.details).toMatchObject({ output, exitCode: 3 });
		const view = rendered(renderBashResult(result, { expanded: true, isPartial: false }, theme, { isError: true }));
		expect(view).toContain("exit 3");
		expect(view).toContain("Command exited with code 99");
		expect(view).toContain("Command timed out after 10 seconds");
		expect(view).toContain("(no output)");
	});

	it("carries timeout facts through native hints without reading error prose", async () => {
		const tool = createBashToolDefinition(tmp(), {
			operations: {
				exec: async (_command, _cwd, options) => {
					options.onData(Buffer.from("partial\n"));
					throw new Error("timeout:2");
				},
			},
		});
		const error = await tool
			.execute("t", { command: "example" }, undefined, undefined, fakeCtx({ cwd: process.cwd() }) as never)
			.catch((value: unknown) => value);
		expect(error).toBeInstanceOf(BashExecutionError);
		const failure = error as BashExecutionError;
		expect(failure.details).toMatchObject({ output: "partial\n", termination: "timeout", timeoutSeconds: 2 });
		failure.message = "A newly worded deadline report";
		expect(() =>
			foregroundFailure(failure, { dir: tmp(), seconds: 2, clamped: false, cwd: tmp(), how: "deadline" }),
		).toThrow(/A newly worded deadline report\n\nIf it needs longer/);
	});

	it("does not add timeout advice to command output that happens to mention timeouts", () => {
		expect(() =>
			foregroundFailure(new Error("Command timed out after is ordinary output"), {
				dir: tmp(),
				seconds: 2,
				clamped: false,
				cwd: tmp(),
				how: "deadline",
			}),
		).toThrow(/^Command timed out after is ordinary output$/);
	});

	it("surfaces a crisp 1-line passing Vitest summary when collapsed while keeping full output on expand", () => {
		const output = [
			" RUN  v4.0.0 /repo",
			" ✓ test/a.test.ts (5 tests) 12ms",
			" ✓ test/b.test.ts (9 tests) 18ms",
			"",
			" Test Files  2 passed (2)",
			"      Tests  14 passed (14)",
			"   Start at  12:00:00",
			"   Duration  312ms",
		].join("\n");
		const result = { content: [{ type: "text" as const, text: output }], details: { exitCode: 0, output } };

		const collapsed = rendered(
			renderBashResult(result, { expanded: false, isPartial: false }, theme, { isError: false }),
		);
		expect(collapsed).toContain("exit 0 · ✓ 2 test files, 14 tests passed · 8 lines");
		expect(collapsed).not.toContain("✓ test/a.test.ts");

		const expanded = rendered(
			renderBashResult(result, { expanded: true, isPartial: false }, theme, { isError: false }),
		);
		expect(expanded).toContain("exit 0 · ✓ 2 test files, 14 tests passed · 8 lines");
		expect(expanded).toContain("✓ test/a.test.ts (5 tests) 12ms");
		expect(expanded).toContain("Duration  312ms");
	});

	it("summarizes passing Cargo test and oxfmt/oxlint runs", () => {
		const cargo = [
			"running 10 tests",
			"test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.02s",
			"running 5 tests",
			"test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s",
		].join("\n");
		expect(bashOutcome(cargo, false, false, undefined, { exitCode: 0, output: cargo }).summary).toBe(
			"exit 0 · ✓ 15 passed (1 ignored) · 4 lines",
		);

		const oxfmt = "Finished in 45ms on 12 files using 8 threads.\n";
		expect(bashOutcome(oxfmt, false, false, undefined, { exitCode: 0, output: oxfmt }).summary).toBe(
			"exit 0 · ✓ 12 files (45ms) · 1 line",
		);

		const oxlint = "Found 0 warnings and 0 errors.\nFinished in 120ms on 42 files with 8 threads.\n";
		expect(bashOutcome(oxlint, false, false, undefined, { exitCode: 0, output: oxlint }).summary).toBe(
			"exit 0 · ✓ 0 errors, 0 warnings (42 files, 120ms) · 2 lines",
		);
	});

	it("never hides failure output or attaches a pass badge on non-zero exit runs", () => {
		const failedVitest = [
			" FAIL  test/a.test.ts > fails cleanly",
			"AssertionError: expected 1 to be 2",
			" Test Files  1 failed | 1 passed (2)",
			"      Tests  1 failed | 5 passed (6)",
		].join("\n");
		const result = {
			content: [{ type: "text" as const, text: failedVitest }],
			details: { exitCode: 1, output: failedVitest },
		};
		const collapsed = rendered(
			renderBashResult(result, { expanded: false, isPartial: false }, theme, { isError: true }),
		);
		expect(collapsed).toContain("exit 1 · 4 lines");
		expect(collapsed).not.toContain("✓");
		expect(collapsed).toContain("AssertionError: expected 1 to be 2");
	});
});

describe("verification badges", () => {
	it.each([
		"Test Files  1 failed | 2 passed (3)",
		"Test Suites: 1 failed, 2 passed, 3 total",
		"test result: FAILED. 4 passed; 2 failed; 0 ignored",
		"Found 0 warnings and 1 error.",
		"=== 1 failed, 5 passed in 2.20s ===",
	])("does not claim a clean run when an earlier runner reports %s", (failure) => {
		const output = [failure, "more output", "Tests  14 passed (14)"].join("\n");
		for (const keep of [undefined, 1]) {
			const result = bashOutcome(output, false, false, keep, { exitCode: 0, output });
			expect(result.summary).not.toContain("✓");
			expect(result.body).toContain("14 passed");
		}
	});
	it("requires a recorded clean exit and a complete result for a check badge", () => {
		const output = "Tests  14 passed (14)";
		expect(bashOutcome(output, false).summary).not.toContain("✓");
		expect(
			bashOutcome(output, false, false, undefined, {
				exitCode: 0,
				output,
				truncation: truncationFacts(truncateTail("hidden\n" + output, { maxLines: 1 })),
			}).summary,
		).not.toContain("✓");
		expect(bashOutcome(output, false, false, undefined, { exitCode: 0, output }).summary).toContain(
			"✓ 14 tests passed",
		);
	});
});
