import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { agentDetail } from "../../src/octocode/subagents/detail/content.ts";
import { inspectTranscript, recentCalls } from "../../src/octocode/subagents/detail/recent-calls.ts";

const NOW = Date.parse("2026-11-20T12:00:00Z");
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function transcript(id: string, calls: Array<[string, Record<string, unknown>]>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recent-calls-"));
	dirs.push(dir);
	const lines = [
		{ type: "session", id, version: 3, timestamp: "2026-11-20T11:00:00Z", cwd: "/repo" },
		...calls.map(([name, args], index) => ({
			type: "message",
			id: `m${index}`,
			parentId: index ? `m${index - 1}` : null,
			timestamp: new Date(NOW - (calls.length - index) * 60_000).toISOString(),
			message: { role: "assistant", content: [{ type: "toolCall", id: `c${index}`, name, arguments: args }] },
		})),
	];
	fs.writeFileSync(
		path.join(dir, `2026-11-20T11-00-00-000Z_${id}.jsonl`),
		lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
	);
	return dir;
}

describe("recent tool calls and session tail inspection", () => {
	it("lists the last five calls newest first from the child's transcript", () => {
		const dir = transcript(
			"s1",
			Array.from({ length: 7 }, (_, i): [string, Record<string, unknown>] => ["bash", { command: `cmd-${i}` }]),
		);
		const calls = recentCalls(dir, "s1");
		expect(calls.map((call) => call.args)).toEqual([
			"command=cmd-6",
			"command=cmd-5",
			"command=cmd-4",
			"command=cmd-3",
			"command=cmd-2",
		]);
	});

	it("reads only the file's tail, widening until enough calls are found", () => {
		const pad = "x".repeat(2000);
		const big = transcript(
			"s3",
			Array.from({ length: 600 }, (_, i): [string, Record<string, unknown>] => [
				"bash",
				{ command: `c${i}`, note: pad },
			]),
		);
		const bigEntry = fs.readdirSync(big)[0] ?? "";
		expect(fs.statSync(path.join(big, bigEntry)).size).toBeGreaterThan(1024 * 1024);
		expect(recentCalls(big, "s3").map((call) => call.args.split(" ")[0])).toEqual([
			"command=c599",
			"command=c598",
			"command=c597",
			"command=c596",
			"command=c595",
		]);
		// Sparse calls: only the oldest few lines hold tool calls, far outside the first 256 KiB window.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recent-calls-"));
		dirs.push(dir);
		const line = (o: unknown) => JSON.stringify(o);
		const filler = Array.from({ length: 300 }, (_, i) =>
			line({
				type: "message",
				id: `f${i}`,
				parentId: null,
				timestamp: "2026-11-20T11:30:00Z",
				message: { role: "user", content: pad },
			}),
		);
		const call = (i: number) =>
			line({
				type: "message",
				id: `k${i}`,
				parentId: null,
				timestamp: "2026-11-20T11:00:00Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: `k${i}`, name: "read", arguments: { path: `p${i}` } }],
				},
			});
		fs.writeFileSync(
			path.join(dir, "2026-11-20T11-00-00-000Z_s4.jsonl"),
			[
				line({ type: "session", id: "s4", version: 3, timestamp: "2026-11-20T11:00:00Z", cwd: "/" }),
				call(0),
				call(1),
				...filler,
			].join("\n") + "\n",
		);
		expect(recentCalls(dir, "s4").map((c) => c.args)).toEqual(["path=p1", "path=p0"]);
	});

	it("is empty without a transcript file", () => {
		expect(recentCalls(os.tmpdir() + "/does-not-exist-recent", "s1")).toEqual([]);
	});

	it("shows on the agent page with the call's age", () => {
		const dir = transcript("s2", [["read", { path: "a.ts" }]]);
		const member = {
			id: "x",
			role: "r",
			pid: 1,
			status: "working",
			joinedAt: NOW,
			updatedAt: NOW,
			toolCalls: 1,
			input: 0,
			cacheRead: 0,
			output: 0,
			cost: 0,
			unpriced: false,
		} as Member;
		const detail = agentDetail({ member, now: NOW, traffic: [], calls: recentCalls(dir, "s2") });
		const row = detail.facts.find(([label]) => label === "recent calls");
		expect(row?.[1]).toContain("read path=a.ts");
		expect(row?.[1]).toMatch(/\(1m ago\)|ago/);
	});

	it("extracts multi-line thinking blocks, toolResult outputs, latest output, and context tokens", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inspect-tail-"));
		dirs.push(dir);
		const entries = [
			{ type: "session", id: "s9", version: 3, timestamp: "2026-11-20T11:50:00Z", cwd: "/repo" },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: new Date(NOW - 30_000).toISOString(),
				message: {
					role: "assistant",
					usage: { input: 4_000, cacheRead: 76_000, cacheWrite: 0, output: 1_200 },
					content: [
						{ type: "thinking", thinking: "First check the lock table.\nThen verify bash script confinement." },
						{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "yarn test" } },
					],
				},
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: new Date(NOW - 20_000).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					isError: false,
					content: [{ type: "text", text: "\nTest Files  4 passed (4)\nTests  39 passed\n" }],
				},
			},
			{
				type: "message",
				id: "m3",
				parentId: "m2",
				timestamp: new Date(NOW - 5_000).toISOString(),
				message: {
					role: "assistant",
					usage: { input: 2_000, cacheRead: 82_000, cacheWrite: 0, output: 600 },
					content: [
						{ type: "thinking", thinking: "All 39 checks passed cleanly." },
						{ type: "text", text: "done: Fixed script confinement and verified all 4 suites." },
					],
				},
			},
		];
		fs.writeFileSync(
			path.join(dir, "2026-11-20T11-50-00-000Z_s9.jsonl"),
			entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
		);

		const inspected = inspectTranscript(dir, "s9");
		expect(inspected.contextTokens).toBe(84_600);
		expect(inspected.lastOutput).toBe("done: Fixed script confinement and verified all 4 suites.");
		expect(inspected.thinking.map((t) => t.text)).toEqual([
			"All 39 checks passed cleanly.",
			"First check the lock table.\nThen verify bash script confinement.",
		]);
		expect(inspected.recentCalls).toEqual([
			expect.objectContaining({
				name: "bash",
				args: "command=yarn test",
				output: "Test Files 4 passed (4)",
			}),
		]);
	});
});
