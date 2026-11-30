/** @vitest-environment jsdom */
import { ApplicationProjection, type FeedEvent } from "@octocodeai/octocode-projections";
import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBacklogStore } from "../src/app/extension.ts";
import { LiveProvider, useLive } from "../src/app/live/session.tsx";
import { FakeSocket } from "./helpers.ts";

beforeEach(() => {
	FakeSocket.instances = [];
	vi.stubGlobal("WebSocket", FakeSocket);
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function mount() {
	let live!: ReturnType<typeof useLive>;
	function Capture() {
		const source = useLive();
		useEffect(() => {
			live = source;
		}, [source]);
		return null;
	}
	render(
		<LiveProvider
			access="token"
			backlog={createBacklogStore({ repo: "r", generatedAt: 0, states: ["todo"], idleMs: 1, items: [] })}
		>
			<Capture />
		</LiveProvider>,
	);
	return () => live;
}

const snapshot = {
	protocolVersion: 1,
	cursor: { sessionId: "s", epoch: "s", sequence: 0 },
	at: 1,
	type: "snapshot",
	snapshot: {
		sessionId: "s",
		streaming: true,
		runId: "run",
		messages: [{ id: "answer", role: "assistant", text: "", complete: false, order: 0 }],
		steering: [],
		followUp: [],
		receipts: [],
		capabilities: [],
	},
};
const delta = (sequence: number) => ({
	protocolVersion: 1,
	cursor: { sessionId: "s", epoch: "s", sequence },
	at: 1 + sequence,
	type: "event",
	event: { type: "message.delta", messageId: "answer", delta: ".", text: `progress ${sequence}` },
});

it("projects a burst of stream deltas once per frame and keeps the first-seen times exact", () => {
	const live = mount();
	act(() => FakeSocket.instances[0].receive("application", snapshot));
	const update = vi.spyOn(ApplicationProjection.prototype, "update");
	act(() => {
		for (let sequence = 1; sequence <= 50; sequence++) FakeSocket.instances[0].receive("application", delta(sequence));
	});
	act(() => vi.advanceTimersByTime(101));
	// Fifty deltas arrived inside one frame: the transcript is projected at most once for them.
	expect(update.mock.calls.length).toBeLessThanOrEqual(1);
	expect(live().session.getState().application?.messages[0].text).toBe("progress 50");
	const events = live().workspace.getState().snapshot?.events as FeedEvent[];
	expect(events.map((event) => event.text)).toEqual(["progress 50"]);
	// The answer became visible with the first delta (at 2), one millisecond after the run started (at 1).
	expect(events[0].thoughtMs).toBe(1);
	expect(events[0].at).toBe(2);
	expect(live().session.getState().run).toEqual({ id: "run", startedAt: 1 });
});
