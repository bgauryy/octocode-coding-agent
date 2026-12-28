/** @vitest-environment jsdom */
import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App.tsx";
import { createBacklogStore } from "../src/app/extension.ts";
import { DiffView } from "../src/app/live/DiffView.tsx";
import { RunIndicator, ThoughtFor } from "../src/app/live/RunIndicator.tsx";
import { TerminalTranscript } from "../src/app/live/TerminalView.tsx";
import { Button } from "../src/app/ui/primitives.tsx";

describe("loaders", () => {
	it("marks a loading button busy, keeps its label and blocks repeat clicks", async () => {
		const user = userEvent.setup();
		const onClick = vi.fn();
		render(
			<Button loading onClick={onClick}>
				Save item
			</Button>,
		);
		const button = screen.getByRole("button", { name: "Save item" });
		expect(button).toHaveAttribute("aria-busy", "true");
		expect(button).toBeDisabled();
		await user.click(button);
		expect(onClick).not.toHaveBeenCalled();
	});

	it("shows a loading board instead of an empty one until the first snapshot arrives", () => {
		history.replaceState(null, "", "#board");
		const empty = {
			repo: "r",
			generatedAt: 0,
			states: ["backlog", "todo", "ongoing", "done"] as const,
			idleMs: 1,
			items: [],
		};
		const store = createBacklogStore(empty, false);
		render(<App backlog={store} live={null} />);
		expect(screen.getByRole("status", { name: "Loading board" })).toBeInTheDocument();
		expect(screen.queryByText("Your next idea starts here")).not.toBeInTheDocument();
		act(() => store.getState().setSnapshot(empty));
		expect(screen.queryByRole("status", { name: "Loading board" })).not.toBeInTheDocument();
		expect(screen.getByText("Your next idea starts here")).toBeInTheDocument();
	});
});

describe("run indicator", () => {
	beforeEach(() => vi.useFakeTimers({ now: 10_000 }));
	afterEach(() => vi.useRealTimers());

	it("names the phase and counts elapsed seconds while a run is active", () => {
		const { rerender } = render(<RunIndicator phase={{ kind: "thinking" }} startedAt={7_000} />);
		expect(screen.getByText("Thinking")).toBeInTheDocument();
		expect(screen.getByText("3s")).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(2_000));
		expect(screen.getByText("5s")).toBeInTheDocument();
		rerender(<RunIndicator phase={{ kind: "tool", name: "bash" }} startedAt={7_000} />);
		expect(screen.getByText("Running bash")).toBeInTheDocument();
		rerender(<RunIndicator phase={{ kind: "idle" }} startedAt={7_000} />);
		expect(screen.queryByText(/Running|Thinking|Writing/)).not.toBeInTheDocument();
	});

	it("counts a retry down to its attempt, then names the retry alone", () => {
		render(<RunIndicator phase={{ kind: "retrying", detail: "Retry 1 of 3", until: 14_500 }} startedAt={10_000} />);
		expect(screen.getByText("Retry 1 of 3 in 5s")).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(3_000));
		expect(screen.getByText("Retry 1 of 3 in 2s")).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(2_000));
		expect(screen.getByText("Retry 1 of 3")).toBeInTheDocument();
	});

	it("removes the live timer and working mark when the connection drops", () => {
		const phase = { kind: "retrying", detail: "Retry 1 of 3", until: 14_500 } as const;
		const view = render(<RunIndicator phase={phase} startedAt={10_000} />);
		expect(screen.getByText("Retry 1 of 3 in 5s")).toBeVisible();
		view.rerender(<RunIndicator phase={phase} startedAt={10_000} stale />);
		expect(screen.getByText("last known")).toBeVisible();
		expect(screen.getByText("Retry 1 of 3")).toBeVisible();
		expect(view.container.querySelector(".mark-running, .run-elapsed")).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
		view.rerender(<RunIndicator phase={{ kind: "idle" }} />);
		expect(view.container).toBeEmptyDOMElement();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("displays the host's compaction reason, summary progress and elapsed time on a restored run", () => {
		render(
			<RunIndicator
				phase={{ kind: "compacting", progress: { reason: "threshold", elapsedMs: 17_400, receivedChars: 512 } }}
			/>,
		);
		expect(screen.getByText("Context threshold reached · 512 summary characters received")).toBeVisible();
		expect(screen.getByText("17s")).toBeVisible();
	});

	it("summarizes thinking time on the answer", () => {
		render(<ThoughtFor ms={12_400} />);
		expect(screen.getByText("First response in 12s")).toBeInTheDocument();
	});
});

describe("terminal transcript", () => {
	beforeEach(() => vi.useFakeTimers({ now: 5_000 }));
	afterEach(() => vi.useRealTimers());

	it("renders each tool call as a prompt line with its status and output", () => {
		render(
			<TerminalTranscript
				entries={[
					{ id: 1, at: 1_000, command: "bash", output: "npm test\n3 passed", status: "done" },
					{ id: 2, at: 2_000, command: "edit", output: "", status: "failed" },
					{ id: 3, at: 4_000, command: "grep", output: "aria-modal", status: "running" },
				]}
			/>,
		);
		const log = screen.getByRole("log", { name: "Terminal transcript" });
		const entries = within(log).getAllByRole("listitem");
		expect(entries).toHaveLength(3);
		expect(within(entries[0]).getByText("bash")).toBeInTheDocument();
		expect(within(entries[0]).getByText(/3 passed/)).toBeInTheDocument();
		expect(within(entries[1]).getByText("failed")).toBeInTheDocument();
		expect(within(entries[2]).getByText("running · 1s")).toBeInTheDocument();
	});

	it("lets the reader scroll up even when the transcript started empty", () => {
		const view = render(<TerminalTranscript entries={[]} />);
		view.rerender(
			<TerminalTranscript entries={[{ id: 1, at: 1_000, command: "bash", output: "line", status: "done" }]} />,
		);
		const log = screen.getByRole("log", { name: "Terminal transcript" });
		// jsdom has no layout: give the log a scrolled-up geometry, then scroll.
		Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1_000 });
		Object.defineProperty(log, "clientHeight", { configurable: true, value: 100 });
		log.scrollTop = 0;
		act(() => {
			log.dispatchEvent(new Event("scroll"));
		});
		expect(screen.getByRole("button", { name: /latest/i })).toBeInTheDocument();
	});

	it("explains an empty transcript", () => {
		render(<TerminalTranscript entries={[]} />);
		expect(screen.getByText("No commands yet")).toBeInTheDocument();
	});

	it("keeps cached command output without counting a historical start as ongoing", () => {
		render(
			<TerminalTranscript
				live={false}
				entries={[{ id: 1, at: 1000, command: "build", output: "checked", status: "running" }]}
			/>,
		);
		expect(screen.getByText("checked")).toBeVisible();
		expect(screen.getByText("last reported: running")).toBeVisible();
		expect(screen.queryByText(/1 running/)).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("renders a single slugged status-not-run class for skipped/cancelled commands", () => {
		render(
			<TerminalTranscript
				entries={[{ id: 1, at: 1000, command: "bash · rm -rf", output: "Denied", status: "not run" }]}
			/>,
		);
		const item = within(screen.getByRole("log", { name: "Terminal transcript" })).getByRole("listitem");
		expect(item).toHaveClass("terminal-entry", "status-not-run");
		expect(item).not.toHaveClass("status-not");
	});
});

describe("file diffs", () => {
	it("shows each changed file with added and removed counts and marks every line", () => {
		render(
			<DiffView
				diffs={[
					{
						path: "src/a.ts",
						type: "edit",
						diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old line\n+new line\n context",
					},
				]}
			/>,
		);
		const file = screen.getByRole("figure", { name: "src/a.ts: 1 added, 1 removed" });
		expect(within(file).getByText("+new line")).toHaveClass("diff-add");
		expect(within(file).getByText("-old line")).toHaveClass("diff-del");
		expect(within(file).getByText("@@ -1,2 +1,2 @@")).toHaveClass("diff-hunk");
	});
});
