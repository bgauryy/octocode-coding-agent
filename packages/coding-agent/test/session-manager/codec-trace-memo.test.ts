import { describePayloadLayers, PayloadLayerMemo, type RequestTrace } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { SessionCodec } from "../../src/core/session-manager/codec.ts";

/**
 * A request trace described through a memo shares its unchanged layers with the previous request's trace; the session
 * file's delta encoding writes the very bytes it writes for a freshly described trace.
 */

function payloads(turns: number): Record<string, unknown>[] {
	const wire: Record<string, unknown>[] = [];
	const out: Record<string, unknown>[] = [];
	for (let turn = 1; turn <= turns; turn++) {
		wire.push({ role: "user", content: [{ type: "text", text: `Turn ${turn}: ${"look. ".repeat(turn % 5)}` }] });
		const marked = wire.map((message, index) =>
			index === wire.length - 1
				? { ...message, content: [{ ...(message.content as object[])[0], cache_control: { type: "ephemeral" } }] }
				: { ...message },
		);
		out.push({
			tools: [{ name: "bash", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "1h" } }],
			system: [{ type: "text", text: "system", cache_control: { type: "ephemeral", ttl: "1h" } }],
			messages: marked,
		});
		wire.push({ role: "assistant", content: `Answer ${turn}` });
		// A compaction a third of the way: the history restarts.
		if (turn === Math.floor(turns / 3)) wire.splice(0, wire.length - 2);
	}
	return out;
}

/** The line of each trace's assistant entry, in order, as the codec writes them. */
function stored(traces: RequestTrace[]): string[] {
	const codec = new SessionCodec();
	return traces.map((trace, i) => {
		const entry = {
			type: "message",
			id: `entry-${i}`,
			parentId: i === 0 ? null : `entry-${i - 1}`,
			timestamp: "2026-12-01T00:00:00.000Z",
			message: { role: "assistant", content: [], requestTrace: trace },
		};
		const line = codec.line(entry);
		codec.observe(entry);
		return line;
	});
}

describe("request traces from a memo in the session file", () => {
	it("are stored byte for byte as fresh traces are", () => {
		const requests = payloads(30);
		const fresh = requests.map((payload) => describePayloadLayers("anthropic-messages", payload)!);
		const memo = new PayloadLayerMemo();
		const shared = requests.map((payload) => describePayloadLayers("anthropic-messages", payload, memo)!);
		expect(shared.map((trace) => JSON.stringify(trace))).toEqual(fresh.map((trace) => JSON.stringify(trace)));

		const freshLines = stored(fresh.map((trace) => ({ ...trace, layers: trace.layers.slice() })));
		const sharedLines = stored(shared);
		expect(sharedLines).toEqual(freshLines);
		expect(sharedLines.filter((line) => line.includes('"base"')).length).toBeGreaterThan(20);
	});

	it("read back as the traces that were written", () => {
		const requests = payloads(12).map((payload) => describePayloadLayers("anthropic-messages", payload)!);
		const lines = stored(requests);
		const codec = new SessionCodec();
		const read = lines.map((line) => codec.decode(JSON.parse(line)) as { message: { requestTrace: RequestTrace } });
		expect(read.map((entry) => JSON.stringify(entry.message.requestTrace))).toEqual(
			requests.map((trace) => JSON.stringify(trace)),
		);
	});
});
