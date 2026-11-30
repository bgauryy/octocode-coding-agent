/** @vitest-environment jsdom */
import type { ApplicationReceipt, ApplicationSnapshot } from "@octocodeai/octocode-contracts";
import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { useStore } from "zustand";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBacklogStore } from "../src/app/extension.ts";
import type * as SessionModule from "../src/app/live/session.tsx";
import { FakeSocket } from "./helpers.ts";

// Each render of a live component reads the live session once; counting those reads counts its renders.
const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/app/live/session.tsx", async (importOriginal) => {
	const actual = await importOriginal<typeof SessionModule>();
	return {
		...actual,
		useLive: () => {
			reads.count++;
			return actual.useLive();
		},
	};
});
const { LiveProvider, useLive: readLive } = await vi.importActual<typeof SessionModule>("../src/app/live/session.tsx");
const { LiveRun } = await import("../src/app/live/ActivityView.tsx");
const { SessionRequests } = await import("../src/app/live/SessionRequests.tsx");

beforeEach(() => {
	FakeSocket.instances = [];
	vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

type Live = ReturnType<typeof readLive>;
function mount(children: (live: () => Live) => React.ReactNode) {
	let live!: Live;
	function Capture() {
		const source = readLive();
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
			{children(() => live)}
		</LiveProvider>,
	);
	return () => live;
}

const application = (text: string): ApplicationSnapshot => ({
	sessionId: "s",
	streaming: true,
	runId: "run",
	messages: [{ id: "answer", role: "assistant", text, complete: false, order: 0 }],
	steering: [],
	followUp: [],
	receipts: [],
	capabilities: [],
});

describe("narrow live selections", () => {
	it("does not re-render the run line for a streamed delta that leaves the phase as it was", () => {
		const live = mount(() => <LiveRun />);
		act(() =>
			live().session.setState({
				application: application("Hel"),
				run: { id: "run", startedAt: 1 },
				status: { tone: "live", text: "Live" },
			}),
		);
		reads.count = 0;
		act(() => {
			for (let index = 0; index < 20; index++) live().session.setState({ application: application(`Hello ${index}`) });
		});
		expect(reads.count).toBe(0);
		// A phase change still reaches it.
		act(() =>
			live().session.setState({
				application: {
					...application("Hello"),
					tools: [{ toolCallId: "t", toolName: "bash", text: "", status: "running", order: 1 }],
				},
			}),
		);
		expect(reads.count).toBeGreaterThan(0);
	});

	it("does not re-render the request list while the composer text changes", () => {
		const receipts: ApplicationReceipt[] = [{ id: "r1", status: "failed" }];
		function Composer() {
			const { workspace } = readLive();
			useStore(workspace, (state) => state.drafts["session-command:s"]);
			return <SessionRequests sessionId="s" receipts={receipts} />;
		}
		const live = mount(() => <Composer />);
		act(() => {
			live().workspace.getState().setDraft("session-sent:s:r1", { id: "r1", text: "sent words" });
			live().workspace.getState().setDraft("session-command:s", { id: "d", text: "a" });
		});
		reads.count = 0;
		act(() => {
			for (const text of ["ab", "abc", "abcd"])
				live().workspace.getState().setDraft("session-command:s", { id: "d", text });
			live().workspace.getState().setDraft("comment:B1", { id: "c", text: "unrelated" });
		});
		expect(reads.count).toBe(0);
		// Clearing the draft enables Restore again, so the list redraws.
		act(() => live().workspace.getState().setDraft("session-command:s", null));
		expect(reads.count).toBeGreaterThan(0);
	});
});
