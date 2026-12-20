import type { ApplicationFrame } from "@octocodeai/octocode-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeltaWindow } from "../src/core/application/service/delta-window.ts";
import type { ProjectionFrame } from "../src/core/rust-core/napi-projection-types.ts";

const cursor = (sequence: number) => ({ sessionId: "s", epoch: "e", sequence });

/** A frame as Rust writes it, with the meta the addon reads from it. */
function append(sequence: number, delta: string, messageId = "m", block = 0): ProjectionFrame {
	const frame = {
		protocolVersion: 1,
		cursor: cursor(sequence),
		at: 1,
		type: "event",
		event: { type: "message.delta", messageId, delta, block: { index: block, length: sequence * 2 } },
	};
	return { line: JSON.stringify(frame), kind: "delta", sequence, messageId, block, delta };
}

const other = (sequence: number): ProjectionFrame => ({
	line: JSON.stringify({
		protocolVersion: 1,
		cursor: cursor(sequence),
		at: 1,
		type: "event",
		event: { type: "run.started", runId: "r" },
	}),
	kind: "event",
	sequence,
});

const toolProgress = (sequence: number, toolCallId: string, text: string): ProjectionFrame => ({
	line: JSON.stringify({
		protocolVersion: 1,
		cursor: cursor(sequence),
		at: 1,
		type: "event",
		event: { type: "tool.progress", toolCallId, toolName: "bash", text, status: "running" },
	}),
	kind: "event",
	sequence,
});

const toolCompleted = (sequence: number, toolCallId: string): ProjectionFrame => ({
	line: JSON.stringify({
		protocolVersion: 1,
		cursor: cursor(sequence),
		at: 1,
		type: "event",
		event: { type: "tool.completed", toolCallId, toolName: "bash", text: "done", status: "completed", isError: false },
	}),
	kind: "event",
	sequence,
});

function window() {
	const sent: ApplicationFrame[] = [];
	let parsed = 0;
	const errors: unknown[] = [];
	const delta = new DeltaWindow(
		(frame) => void sent.push(frame),
		(line) => {
			parsed++;
			return JSON.parse(line) as ApplicationFrame;
		},
		(error) => void errors.push(error),
		16,
	);
	return { delta, sent, errors, parsed: () => parsed };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the deltas of one window", () => {
	it("send the first at once and join the rest into one frame, parsing the lines of the frames sent only", () => {
		const { delta, sent, parsed } = window();
		delta.push(append(1, "a"));
		expect(sent).toHaveLength(1);
		for (const [i, piece] of ["b", "c", "d"].entries()) delta.push(append(2 + i, piece));
		expect(sent).toHaveLength(1);
		vi.advanceTimersByTime(16);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toMatchObject({
			cursor: { sequence: 4 },
			fromSequence: 2,
			event: { delta: "bcd", block: { index: 0, length: 4 } },
		});
		expect(parsed()).toBe(2);
	});

	it("are delivered before any other frame, which they never overtake", () => {
		const { delta, sent } = window();
		delta.push(append(1, "a"));
		delta.push(append(2, "b"));
		delta.push(append(3, "c"));
		delta.push(other(4));
		expect(sent.map((frame) => frame.cursor.sequence)).toEqual([1, 3, 4]);
		expect(sent[1]).toMatchObject({ fromSequence: 2 });
	});

	it("do not join across messages, blocks or a gap in the sequence", () => {
		const { delta, sent } = window();
		delta.push(append(1, "a"));
		delta.push(append(2, "b"));
		delta.push(append(3, "c", "m", 1));
		delta.push(append(4, "d", "n", 1));
		delta.push(append(6, "e", "n", 1));
		delta.dispose();
		expect(sent.map((frame) => frame.cursor.sequence)).toEqual([1, 2, 3, 4, 6]);
		expect(sent.every((frame) => !("fromSequence" in frame && frame.fromSequence !== undefined))).toBe(true);
	});

	it("flush on dispose and stop the timer", () => {
		const { delta, sent } = window();
		delta.push(append(1, "a"));
		delta.push(append(2, "b"));
		delta.dispose();
		expect(sent).toHaveLength(2);
		vi.advanceTimersByTime(100);
		expect(sent).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("report a failure of the timer's delivery instead of losing it", () => {
		const errors: unknown[] = [];
		const delta = new DeltaWindow(
			(frame) => {
				if (frame.cursor.sequence === 2) throw new Error("sink broke");
			},
			(line) => JSON.parse(line) as ApplicationFrame,
			(error) => void errors.push(error),
		);
		delta.push(append(1, "a"));
		delta.push(append(2, "b"));
		vi.advanceTimersByTime(16);
		expect(String(errors[0])).toContain("sink broke");
	});

	it("coalesces consecutive tool.progress snapshots for the same toolCallId and flushes before tool.completed", () => {
		const { delta, sent, parsed } = window();
		delta.push(toolProgress(1, "call-1", "line 1"));
		expect(sent).toHaveLength(1);
		delta.push(toolProgress(2, "call-1", "line 2"));
		delta.push(toolProgress(3, "call-1", "line 3"));
		expect(sent).toHaveLength(1);
		expect(parsed()).toBe(1);
		delta.push(toolCompleted(4, "call-1"));
		expect(sent).toHaveLength(3);
		expect(sent[1]).toMatchObject({
			cursor: { sequence: 3 },
			fromSequence: 2,
			event: { type: "tool.progress", toolCallId: "call-1", text: "line 3" },
		});
		expect(sent[2]).toMatchObject({
			cursor: { sequence: 4 },
			event: { type: "tool.completed", toolCallId: "call-1" },
		});
		expect(parsed()).toBe(3);
	});

	it("does not coalesce tool.progress across different toolCallIds", () => {
		const { delta, sent } = window();
		delta.push(toolProgress(1, "call-1", "a1"));
		delta.push(toolProgress(2, "call-1", "a2"));
		delta.push(toolProgress(3, "call-2", "b1"));
		delta.push(toolProgress(4, "call-2", "b2"));
		vi.advanceTimersByTime(16);
		expect(sent.map((frame) => frame.cursor.sequence)).toEqual([1, 2, 4]);
		expect(sent[2]).toMatchObject({
			cursor: { sequence: 4 },
			fromSequence: 3,
			event: { type: "tool.progress", toolCallId: "call-2", text: "b2" },
		});
	});
});
