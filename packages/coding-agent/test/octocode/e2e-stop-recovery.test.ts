import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { AGENT_RESULT_TYPE } from "../../src/octocode/shared/messages.ts";
import type { Report } from "../../src/octocode/subagents/handoff/pending.ts";
import { prompt, records, requestsOf, settledRuns } from "./e2e-a2a-helpers.ts";
import { killEverything, type Run, sandbox, script, startEndpoint, until } from "./e2e-real-process-harness.ts";

async function close(run: Run) {
	run.process.stdin!.end();
	expect((await run.exited).code, run.stderr()).toBe(0);
}

it("keeps a requested stop final across restart and wakes only for a fresh run of that worker", async () => {
	const endpoint = await startEndpoint();
	const box = sandbox(endpoint);
	try {
		const start = (file?: string) =>
			box.start(["--mode", "rpc", ...(file ? ["--session", file] : [])], { stdin: "pipe" });
		const first = start();
		const child = script([{ tool: "bash", args: { command: "cat a.txt" } }, { hang: true }]);
		const launch = script([
			{ tool: "agent", args: { background: true, profile: "researcher", goal: "read a.txt", task: child } },
			{ text: "waiting" },
		]);
		prompt(first, "launch", launch);
		await until(
			() => settledRuns(first) === 1 && requestsOf(endpoint, child).length >= 2,
			"child waiting after its read",
			60000,
			first.stderr,
		);
		expect(requestsOf(endpoint, child).at(-1)?.toolResults.join(" ")).toContain("hi");
		const stop = script([{ tool: "coordinate", args: { action: "stop", id: "{{CHILD}}" } }, { text: "stopped" }]);
		prompt(first, "stop", stop);
		await until(() => settledRuns(first) === 2, "coordinate stop", 30000, first.stderr);
		expect(requestsOf(endpoint, stop).at(-1)?.toolResults.at(-1)).toMatch(/Stopping \S+/);
		const stopped = () =>
			records(first).find((r) => r.type === "message_end" && r.message?.customType === AGENT_RESULT_TYPE)?.message;
		await until(() => !!stopped(), "requested stop receipt", 30000, first.stderr);
		const { details, content } = stopped();
		expect(details).toMatchObject({
			status: "stopped",
			requested: true,
			runId: expect.any(String),
			reportId: expect.any(String),
		});
		first.process.stdin!.write('{"id":"state","type":"get_state"}\n');
		const state = () => records(first).find((r) => r.id === "state")?.data;
		await until(() => !!state(), "parent session", 30000, first.stderr);
		const { sessionId, sessionFile } = state();
		await close(first);
		const dir = path.join(box.project, ".octocode/agent/session-data", sessionId, "reports/pending");
		const reports = () =>
			fs
				.readFileSync(sessionFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((entry) => entry.type === "custom_message" && entry.customType === AGENT_RESULT_TYPE)
				.map((entry) => entry.details);
		expect(reports()).toEqual([details]);
		const put = (name: string, report: Report) =>
			fs.writeFileSync(path.join(dir, name + ".json"), JSON.stringify(report), { mode: 0o600 });
		const success = (runId: string, reportId: string): Report => ({
			reportId,
			wake: true,
			details: { id: details.id, runId, status: "done", outcome: "done", summary: "Done" },
			content: "Background subagent " + details.id + " reported done: " + reportId,
		});
		put("0-stop", { details, content, reportId: details.reportId, wake: false });
		const late = success(details.runId, "LATE_CONFLICT");
		put("1-late", late);
		put("2-copy", late);
		const before = endpoint.requests.length;
		const resumed = start(sessionFile);
		await until(
			() =>
				records(resumed).some((r) => r.type === "rpc_ready") &&
				!fs.readdirSync(dir).some((name) => name.endsWith(".json") || name.includes(".claim-")),
			"recovered reports to settle",
			60000,
			resumed.stderr,
		);
		await close(resumed);
		expect(reports().map((r) => r.reportId)).toEqual([details.reportId]);
		expect(endpoint.requests.slice(before)).toHaveLength(0);
		expect(records(resumed).filter((r) => r.type === "agent_start")).toEqual([]);
		expect(JSON.parse(fs.readFileSync(path.join(dir, "1-late.json.stale"), "utf8"))).toEqual(late);

		const fresh = success(crypto.randomUUID(), "FRESH_COMPLETION");
		put("3-new", fresh);
		put("4-copy", fresh);
		const again = start(sessionFile);
		await until(() => settledRuns(again) > 0, "fresh completion to wake the parent", 60000, again.stderr);
		await close(again);
		expect(settledRuns(again)).toBe(1);
		expect(reports().map((r) => r.reportId)).toEqual([details.reportId, fresh.reportId]);
		const requests = endpoint.requests.slice(before);
		expect(requests).toHaveLength(1);
		const messages = requests[0].messages.map((m) => m.text);
		expect(messages.filter((text) => text.includes("FRESH_COMPLETION"))).toHaveLength(1);
		expect(messages.join("\n")).not.toContain("LATE_CONFLICT");
	} finally {
		await killEverything();
		await endpoint.close();
		fs.rmSync(box.root, { recursive: true, force: true, maxRetries: 5 });
	}
}, 180000);
