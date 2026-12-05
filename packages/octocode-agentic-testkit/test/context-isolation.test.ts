import { describe, expect, it } from "vitest";
import { cacheBreaks, prefixBreaks } from "../src/context.ts";
import { simulateUsage } from "../src/simulated-usage.ts";
import type { CapturedRequest } from "../src/trace.ts";
import { traceOf } from "./matchers-fixtures.ts";

const request = (span: string, content: string, bytes = 100): Partial<CapturedRequest> => ({
	span,
	messages: [{ role: "user", content }],
	bytes,
	usage: { promptTokens: 5000, cachedTokens: 0, completionTokens: 10, estimated: true },
});

describe("context checks keep independent spans separate", () => {
	it("compares interleaved requests only within the same agent and span", () => {
		const trace = traceOf(
			[],
			[request("a", "first"), request("b", "second"), request("a", "first"), request("b", "second")],
		);
		expect(prefixBreaks(trace)).toEqual([]);
		expect(trace).toKeepStablePrefix();
	});

	it("requires a comparable pair, including under negation", () => {
		const trace = traceOf([], [request("a", "same"), request("b", "same")]);
		expect(() => expect(trace).toKeepStablePrefix()).toThrow(/cannot observe/);
		expect(() => expect(trace).not.toKeepStablePrefix()).toThrow(/cannot observe/);
		expect(() => expect(trace).toGrowAtMost(10)).toThrow(/cannot observe/);
	});

	it("does not compare growth across independent sessions", () => {
		const trace = traceOf([], [request("a", "first", 100), request("b", "second", 10000), request("a", "first", 105)]);
		expect(trace).toGrowAtMost(10);
		trace.requests[2].bytes = 111;
		expect(() => expect(trace).toGrowAtMost(10)).toThrow(/grew 11 bytes/);
	});

	it("each span has its own cold first request", () => {
		const trace = traceOf([], [request("a", "first"), request("b", "second")]);
		expect(cacheBreaks(trace)).toEqual([]);
		trace.requests.push({ ...trace.requests[0], index: 2 });
		expect(cacheBreaks(trace)).toMatchObject([{ request: 2 }]);
	});

	it("a compaction in another span excuses neither a rewritten prefix nor a cold read", () => {
		const trace = traceOf([], [request("a", "first"), request("a", "rewritten")]);
		trace.record({ kind: "compaction", agent: "main", span: "b" });
		expect(prefixBreaks(trace, { allowAfterCompaction: true })).toMatchObject([
			{ request: 1, reason: "message-rewritten" },
		]);
		expect(cacheBreaks(trace)).toMatchObject([{ request: 1 }]);
	});

	it("simulated usage cannot borrow another span's warm prefix", () => {
		const trace = traceOf([], [request("a", "same"), request("b", "same"), request("a", "same")]);
		expect(simulateUsage(trace, trace.requests[1], [], "ok", 4).cachedTokens).toBe(0);
		expect(simulateUsage(trace, trace.requests[2], [], "ok", 4).cachedTokens).toBeGreaterThan(0);
	});
});

describe("prefix checks compare the served tool definitions", () => {
	it.each(["description", "schema"])("detects a changed %s with identical tool names", (field) => {
		const tool = {
			type: "function",
			function: { name: "lookup", description: "read", parameters: { type: "object" } },
		};
		const changed = structuredClone(tool);
		if (field === "description") changed.function.description = "write";
		else changed.function.parameters.type = "string";
		const trace = traceOf(
			[],
			[
				{ ...request("a", "same"), tools: ["lookup"], raw: { tools: [tool] } },
				{ ...request("a", "same"), tools: ["lookup"], raw: { tools: [changed] } },
			],
		);
		expect(prefixBreaks(trace)).toMatchObject([{ request: 1, reason: "tools-changed" }]);
		expect(() => expect(trace).toKeepStablePrefix()).toThrow(/tools-changed/);
	});

	it("moving cache markers does not change tool content", () => {
		const tool = { name: "lookup", description: "read", input_schema: { type: "object" } };
		const trace = traceOf(
			[],
			[
				{ ...request("a", "same"), tools: ["lookup"], raw: { tools: [tool] } },
				{
					...request("a", "same"),
					tools: ["lookup"],
					raw: { tools: [{ ...tool, cache_control: { type: "ephemeral" } }] },
				},
			],
		);
		expect(trace).toKeepStablePrefix();
	});
});
