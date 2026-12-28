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

it.each([false, true])(
	"restores cached run status only when the session resumes (board arrived first: %s)",
	(boardFirst) => {
		const live = mount();
		const first = FakeSocket.instances[0];
		act(() => first.receive("application", snapshot));
		expect(live().session.getState().status.tone).toBe("live");
		act(() => first.close(1006));
		expect(live().session.getState().status.tone).toBe("connecting");
		act(() => vi.advanceTimersByTime(500));
		const resumed = FakeSocket.instances[1];
		if (boardFirst) {
			act(() => resumed.receive("snapshot", { repo: "r", generatedAt: 10, states: ["todo"], idleMs: 1, items: [] }));
			expect(live().backlog.getState().snapshot.generatedAt).toBe(10);
			expect(live().session.getState().status.tone).toBe("connecting");
		}
		act(() => resumed.receive("application", { type: "resumed", protocolVersion: 1, cursor: snapshot.cursor, at: 5 }));
		expect(live().session.getState().status.tone).toBe("live");
		expect(live().session.getState().application?.sessionId).toBe("s");
	},
);

it("shows a workspace board as live when there is no session stream", () => {
	const live = mount();
	act(() =>
		FakeSocket.instances[0].receive("snapshot", { repo: "r", generatedAt: 1, states: ["todo"], idleMs: 1, items: [] }),
	);
	expect(live().session.getState().status.tone).toBe("live");
	expect(live().session.getState().application).toBeUndefined();
});

it("keeps a command receipt received while a streamed delta is waiting to paint", async () => {
	const live = mount();
	const receipt = { id: "stop", status: "accepted" };
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ receipt })),
	);
	const socket = FakeSocket.instances[0];
	act(() => {
		socket.receive("application", snapshot);
		socket.receive("application", delta(1));
	});
	const connection = live().session.getState().connection!;
	await act(async () => {
		await connection.execute({ id: receipt.id, sessionId: "s", action: "abort", runId: "run" });
		vi.advanceTimersByTime(101);
	});
	expect(live().session.getState().application?.receipts).toEqual([receipt]);
	expect(live().session.getState().application?.messages[0].text).toBe("progress 1");
});

it("flushes settlement before a suspended paint and never reactivates a previous reply", () => {
	const live = mount();
	const socket = FakeSocket.instances[0];
	const receive = (sequence: number, event: unknown) => socket.receive("application", { ...delta(sequence), event });
	act(() => {
		socket.receive("application", snapshot);
		socket.receive("application", delta(1));
		receive(2, { type: "run.settled", runId: "run", aborted: true });
	});
	const row = () => live().workspace.getState().snapshot?.events[0] as FeedEvent;
	expect(row().message).toMatchObject({ text: "progress 1", status: "aborted", complete: true });
	expect(live().session.getState().application?.streaming).toBe(false);
	act(() => {
		receive(3, { type: "run.started", runId: "next" });
		vi.advanceTimersByTime(101);
	});
	expect(row().message?.status).toBe("aborted");
	expect(live().session.getState().application?.runId).toBe("next");
});
