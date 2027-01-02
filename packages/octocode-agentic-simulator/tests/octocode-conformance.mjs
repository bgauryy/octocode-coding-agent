import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { startGateway, script } from "../../octocode-agentic-testkit/src/gateway.ts";
import { mockMcp } from "../../octocode-agentic-testkit/src/mcp.ts";
import { runOctocodeAgent } from "../../octocode-agentic-testkit/src/adapters/octocode-agent/index.ts";
import { prefixBreaks } from "../../octocode-agentic-testkit/src/context.ts";
import { inspectLifecycle } from "../../octocode-agentic-testkit/src/lifecycle.ts";
import { assertCompletedRuns, lifecycle } from "./fixtures/lifecycle.mjs";
import { inspectHarnessTrace } from "../src/trace-import.mjs";
import { compareRequestReplay, replayRequestContexts } from "../src/request-replay.mjs";

const bundle = fileURLToPath(new URL("fixtures/octocode-source.mjs", import.meta.url));
const env = {
	OCTOCODE_MCP: "0",
	OCTOCODE_MCP_GRAPH: "0",
	OCTOCODE_MCP_BROWSER: "0",
	OCTOCODE_MCP_DESKTOP: "0",
	OCTOCODE_MCP_FREELLAMA: "0",
	OCTOCODE_TELEMETRY: "0",
};

for (const api of ["openai-completions", "anthropic-messages"]) {
	void test(`Octocode source: tool batches, errors, recovery and follow-up preserve context (${api})`, async () => {
		const gateway = await startGateway({
			responder: script(
				[
					{
						toolCalls: [
							{ name: "bash", args: { command: "cat evidence.txt", reason: "Read the fixture" } },
							{ name: "audit_missing_tool", args: {} },
							{ name: "mcp__records__lookup", args: { query: "first" } },
						],
					},
					{ toolCalls: [{ name: "mcp__records__lookup", args: { query: "recovered" } }] },
					{ text: "AUDIT-FIRST-DONE" },
					{ text: "AUDIT-FOLLOW-UP-DONE" },
				],
				{ onExhausted: "fail" },
			),
		});
		const records = mockMcp({
			name: "records",
			trace: gateway.trace,
			tools: [
				{
					name: "lookup",
					description: "Look up a fixture record",
					inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
				},
			],
		});
		records.tool("lookup").failOnce("error").returns("AUDIT-RECOVERED");
		try {
			const run = await runOctocodeAgent({
				bundle,
				gatewayUrl: gateway.url,
				prompt: "Follow up on the previous answer.",
				args: [
					"--mode",
					"json",
					"--no-session",
					"--offline",
					"--trust",
					"--model",
					"testkit/scripted",
					"Read the evidence and look up the record.",
				],
				provider: {
					id: "testkit",
					api,
					model: {
						id: "scripted",
						input: ["text"],
						contextWindow: 128000,
						maxTokens: 2048,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				},
				files: { "evidence.txt": "AUDIT-PRIMARY-EVIDENCE\n" },
				mcp: [records],
				env,
				timeoutMs: 90000,
			});
			assert.equal(
				run.timedOut,
				false,
				JSON.stringify({
					stderr: run.stderr,
					requests: gateway.trace.requests.length,
					lastEvents: run.events.slice(-10).map((event) => event.type),
				}),
			);
			assert.equal(run.exitCode, 0, run.stderr);
			assertCompletedRuns(run.events, 2);
			assert.equal(gateway.trace.requests.length, 4);
			assert.deepEqual(gateway.errors, []);
			const second = gateway.trace.requests[1].messages;
			assert.match(JSON.stringify(second), /AUDIT-PRIMARY-EVIDENCE/);
			assert.match(JSON.stringify(second), /injected error/);
			const results = second.filter((message) => message.role === "tool");
			assert.equal(results.length, 3);
			const calls = second.flatMap((message) => message.tool_calls ?? []);
			assert.deepEqual(
				results.map((result) => result.tool_call_id),
				calls.map((call) => call.id),
			);
			assert.match(JSON.stringify(gateway.trace.requests[2].messages), /AUDIT-RECOVERED/);
			assert.match(JSON.stringify(gateway.trace.requests[3].messages), /AUDIT-FIRST-DONE/);
			assert.deepEqual(prefixBreaks(gateway.trace), []);

			const trace = gateway.trace.toJSON();
			const report = inspectHarnessTrace(trace);
			assert.equal(report.cut, false);
			assert.equal(report.toolProtocol.calls, 4);
			assert.equal(report.toolProtocol.results, 4);
			for (const key of [
				"unmatchedCalls",
				"unmatchedResults",
				"duplicateCallIds",
				"duplicateResultIds",
				"outOfOrderResults",
				"incompleteRequests",
			])
				assert.deepEqual(report.toolProtocol[key], [], key);
			assert.equal(report.tokenUsage.unknownRequests, 0);
			assert.equal(report.tokenUsage.observedPromptTokens, 0);
			assert.ok(report.tokenUsage.estimatedPromptTokens > 0);
			const frames = [...replayRequestContexts(trace)];
			assert.ok(frames.slice(1).every((frame) => frame.removed === 0));
			assert.deepEqual(frames[3].messages, trace.requests[3].messages);

			// A broken capture must fail the same checks that accepted the real run.
			const orphan = structuredClone(trace);
			orphan.requests[2].messages = orphan.requests[2].messages.filter((message) => !message.tool_calls);
			assert.ok(inspectHarnessTrace(orphan).toolProtocol.outOfOrderResults.length > 0);
			assert.equal(compareRequestReplay(trace, orphan).match, false);
			const lost = structuredClone(trace);
			lost.requests[3].messages = lost.requests[3].messages.filter((message) => message.role !== "tool");
			assert.ok(inspectHarnessTrace(lost).toolProtocol.incompleteRequests.length > 0);
			const rewritten = structuredClone(trace);
			rewritten.requests[3].messages[0].content = "rewritten prefix";
			assert.equal(compareRequestReplay(trace, rewritten).match, false);
			for (const event of [{ type: "agent_end" }, { type: "tool_execution_end" }]) {
				assert.ok(inspectLifecycle([...run.events, event], lifecycle).violations.length > 0);
			}
		} finally {
			await Promise.all([records.close(), gateway.close()]);
		}
	});
}
