import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { isBenignNoMatchExit } from "../../src/core/tools/bash/no-match-exit.ts";
import { BashJobs } from "../../src/octocode/files/bash-jobs.ts";
import { renderBashCall, renderBashResult } from "../../src/octocode/files/render.ts";
import { reviewSession } from "../../src/octocode/memory/file/signals.ts";
import { registerBashTool } from "../../src/octocode/native/tools/bash/tool.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { initTheme, theme } from "../../src/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import type { RenderContext } from "../../src/octocode/render/types.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

describe("POSIX search exit-1 no-match classification", () => {
	let tmpDir: string;

	beforeAll(() => initTheme("dark"));

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-bash-nomatch-"));
		fs.writeFileSync(path.join(tmpDir, "sample.txt"), "alpha\nbeta\ngamma\n", "utf8");
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("classifies search commands exiting 1 with 0 bytes as benign no-match, while keeping quiet assertions and errors strict", () => {
		expect(
			isBenignNoMatchExit({
				command: "rg -n 'Merge lines that say|Rewrite a line only|targets: 2 to 10' packages/coding-agent",
				exitCode: 1,
				totalBytes: 0,
			}),
		).toBe(true);
		expect(
			isBenignNoMatchExit({
				command: "cd packages/coding-agent && grep -rn 'needle' src",
				exitCode: 1,
				totalBytes: 0,
			}),
		).toBe(true);
		expect(
			isBenignNoMatchExit({
				command: "git -C /repo grep -n 'needle'",
				exitCode: 1,
				totalBytes: 0,
			}),
		).toBe(true);
		expect(
			isBenignNoMatchExit({
				command: "npx tsc --noEmit 2>&1 | rg 'memory/'",
				exitCode: 1,
				totalBytes: 0,
				allowPipeline: true,
			}),
		).toBe(true);
		// Pipeline disallowed when upstream PIPESTATUS was not proven clean.
		expect(
			isBenignNoMatchExit({
				command: "npx tsc --noEmit 2>&1 | rg 'memory/'",
				exitCode: 1,
				totalBytes: 0,
				allowPipeline: false,
			}),
		).toBe(false);
		// Quiet predicate assertions (`-q`, `--quiet`) keep exit 1 as an error.
		expect(isBenignNoMatchExit({ command: "rg -q 'expected' sample.txt", exitCode: 1, totalBytes: 0 })).toBe(false);
		expect(isBenignNoMatchExit({ command: "grep --quiet 'expected' sample.txt", exitCode: 1, totalBytes: 0 })).toBe(
			false,
		);
		// Redirected output (`> out.txt`) has 0 captured bytes even when matches exist.
		expect(isBenignNoMatchExit({ command: "rg 'alpha' sample.txt > out.txt", exitCode: 1, totalBytes: 0 })).toBe(false);
		// Non-search commands and real error exit codes (`2`) stay errors.
		expect(isBenignNoMatchExit({ command: "false", exitCode: 1, totalBytes: 0 })).toBe(false);
		expect(isBenignNoMatchExit({ command: "test -f missing.txt", exitCode: 1, totalBytes: 0 })).toBe(false);
		expect(isBenignNoMatchExit({ command: "rg -n '[invalid' sample.txt", exitCode: 2, totalBytes: 0 })).toBe(false);
		expect(isBenignNoMatchExit({ command: "rg -n 'needle' sample.txt", exitCode: 1, totalBytes: 12 })).toBe(false);
	});

	it("returns non-error from createBashTool when grep/rg finds 0 matches, and renders ● with exit 1 · no output", async () => {
		const tool = createBashTool(tmpDir);
		const noMatch = await tool.execute("c1", { command: "grep -n 'nonexistent_pattern' sample.txt" });
		expect(noMatch.isError).toBeUndefined();
		expect(noMatch.details?.exitCode).toBe(1);

		const ctx = {
			args: { command: "grep -n 'nonexistent_pattern' sample.txt" },
			state: {},
			executionStarted: true,
			isPartial: false,
			isError: Boolean(noMatch.isError),
			showImages: false,
			expanded: true,
			invalidate: () => {},
		} as unknown as RenderContext & { isError: boolean };
		const body = stripAnsi(
			renderBashResult(noMatch, { expanded: true, isPartial: false }, theme, ctx).render(80).join("\n"),
		);
		const header = stripAnsi(
			renderBashCall({ command: "grep -n 'nonexistent_pattern' sample.txt" }, theme, ctx).render(80).join("\n"),
		);
		expect(header.startsWith("● Bash(")).toBe(true);
		expect(body).toContain("exit 1 · no output");
		expect(body).not.toContain("Error:");

		// Real CLI error (missing file -> exit 2) MUST remain isError: true.
		const realErr = await tool.execute("c2", { command: "grep -n 'alpha' does_not_exist.txt" });
		expect(realErr.isError).toBe(true);
		expect(realErr.details?.exitCode).toBe(2);
	});

	it("handles native registerBashTool pipelines via PIPESTATUS and preserves verify:true strictness", async () => {
		const { api, tools } = fakeHost();
		const jobsDir = fs.mkdtempSync(path.join(tmpDir, "jobs-"));
		registerBashTool(api, new Subcommands(), new BashJobs(jobsDir), () => ({}));
		const bash = tools.get("bash")!;
		const ctx = fakeCtx({ cwd: tmpDir });

		// Clean upstream stage + 0-match grep filter -> not an error.
		const cleanPipe = await bash.execute(
			"p1",
			{ command: "printf 'ok\\n' | grep 'nonexistent_pattern'", reason: "filter output" },
			undefined,
			undefined,
			ctx,
		);
		expect(cleanPipe.isError).toBeUndefined();
		expect(cleanPipe.details?.exitCode).toBe(1);

		// Failing upstream stage + 0-match grep filter -> MUST be an error (`stage 1 of 2 exited 7`).
		const failedPipe = await bash.execute(
			"p2",
			{ command: "sh -c 'exit 7' | grep 'nonexistent_pattern'", reason: "filter output" },
			undefined,
			undefined,
			ctx,
		);
		expect(failedPipe.isError).toBe(true);
		expect(failedPipe.details?.notices?.some((n: string) => n.includes("stage 1 of 2 exited 7"))).toBe(true);

		// Explicit `verify: true` check exiting 1 -> MUST remain an error.
		const verifyNoMatch = await bash.execute(
			"p3",
			{ command: "grep -n 'nonexistent_pattern' sample.txt", reason: "verify token exists", verify: true },
			undefined,
			undefined,
			ctx,
		);
		expect(verifyNoMatch.isError).toBe(true);
	});

	it("does not count toolResult with isError: false and exitCode: 1 as a failed check in session signals", () => {
		const entries = [
			{
				id: "u1",
				parentId: null,
				timestamp: "2026-12-20T00:00:00Z",
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "Check tests" }], timestamp: 0 },
			},
			{
				id: "a1",
				parentId: null,
				timestamp: "2026-12-20T00:00:01Z",
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc1",
							name: "bash",
							arguments: { command: "npx tsc --noEmit 2>&1 | grep 'memory/'" },
						},
					],
					timestamp: 0,
				},
			},
			{
				id: "r1",
				parentId: null,
				timestamp: "2026-12-20T00:00:02Z",
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					content: [{ type: "text", text: "[exit 1 · 0.2s · no output]" }],
					isError: false,
					details: { exitCode: 1 },
				},
			},
			{
				id: "a2",
				parentId: null,
				timestamp: "2026-12-20T00:00:03Z",
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc2",
							name: "bash",
							arguments: { command: "npx tsc --noEmit" },
						},
					],
					timestamp: 0,
				},
			},
			{
				id: "r2",
				parentId: null,
				timestamp: "2026-12-20T00:00:04Z",
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "tc2",
					toolName: "bash",
					content: [{ type: "text", text: "[exit 0 · 0.5s · no output]" }],
					isError: false,
					details: { exitCode: 0 },
				},
			},
		] as unknown as SessionEntry[];

		const review = reviewSession(entries);
		expect(review.signals).toEqual([]);
	});
});
