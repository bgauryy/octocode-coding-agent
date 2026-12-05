/** @vitest-environment jsdom */
/** The board's QA column and the time, steps and spend on cards and in the item detail. */
import type { Snapshot, SnapshotItem } from "@octocodeai/octocode-contracts/snapshot";
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { BoardView } from "../src/app/features/BoardView.tsx";
import { ItemDetail } from "../src/app/features/ItemDetail.tsx";
import { ItemFlow } from "../src/app/features/ItemFlow.tsx";
import { planDrop } from "../src/app/features/board-dnd.ts";
import { filterBoard, indexBacklog } from "../src/app/model/backlog.ts";
import { columnTimes, compactTokens, money } from "../src/app/model/metrics.ts";
import { snapshotItem } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 100 * HOUR;

const spend = (cost: number, fresh: number, over: Partial<NonNullable<SnapshotItem["metrics"]>["spend"]> = {}) => ({
	requests: 63,
	fresh,
	cached: fresh * 7,
	cost,
	unpriced: false,
	activeMs: 38 * MIN,
	...over,
});

const working = snapshotItem("B1", {
	title: "Build the column",
	state: "ongoing",
	assignee: "alex",
	assigneeLive: true,
	startedAt: NOW - 2 * HOUR,
	updatedAt: NOW - MIN,
	progress: { done: 3, total: 5 },
	metrics: {
		spend: spend(0.42, 12_300),
		since: NOW - 2 * HOUR,
		spans: [
			{ state: "todo", fromAt: NOW - 26 * HOUR, toAt: NOW - 2 * HOUR },
			{ state: "ongoing", fromAt: NOW - 2 * HOUR },
		],
	},
});
const reviewing = snapshotItem("B2", {
	title: "Under review",
	state: "ongoing",
	assignee: "sam",
	assigneeLive: true,
	startedAt: NOW - 3 * HOUR,
	review: { startedAt: NOW - 6 * MIN, round: 2, verdict: "Changes required" },
});
const staleReview = snapshotItem("B3", {
	title: "Crashed review",
	state: "ongoing",
	assigneeLive: true,
	review: { startedAt: NOW - HOUR, round: 1 },
});
const quick = snapshotItem("B4", { title: "Fix a typo", state: "todo", size: "quick", goal: "g", why: "w" });
const blocked = snapshotItem("B5", { title: "Waits", state: "todo", priority: "p0", blockedBy: ["B1"] });
const sentBack = snapshotItem("B6", {
	title: "Sent back",
	state: "ongoing",
	assigneeLive: true,
	review: { round: 1, verdict: "Changes required" },
});

const snapshot: Snapshot = {
	repo: "product",
	generatedAt: NOW,
	states: ["backlog", "todo", "ongoing", "done"],
	idleMs: 100 * HOUR,
	items: [working, reviewing, staleReview, quick, blocked, sentBack],
};

const column = (name: RegExp) => screen.getByRole("region", { name });

beforeEach(() => history.replaceState(null, "", "#board"));

describe("QA column", () => {
	it("sits between In progress and Done and holds ongoing items whose review runs now", () => {
		render(<BoardView index={indexBacklog(snapshot)} params={{}} setParams={() => {}} />);
		const titles = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
		const at = (name: string) => titles.findIndex((title) => title?.startsWith(name));
		expect(at("QA")).toBe(at("In progress") + 1);
		expect(at("Done")).toBe(at("QA") + 1);
		const qa = column(/^QA/);
		expect(within(qa).getByRole("link", { name: "Under review" })).toBeInTheDocument();
		expect(within(qa).getByText("QA round 2/2")).toBeInTheDocument();
		expect(within(qa).getByText(/Last verdict: Changes required/)).toBeInTheDocument();
		expect(within(qa).getByText("1")).toHaveClass("count");
		// A marker older than its hold is a crashed review: the item shows as In progress.
		const progress = column(/^In progress/);
		expect(within(progress).queryByRole("link", { name: "Under review" })).toBeNull();
		expect(within(progress).getByRole("link", { name: "Crashed review" })).toBeInTheDocument();
		expect(within(progress).getByText("3")).toHaveClass("count");
		// Sent back by QA: the verdict shows on the In progress card.
		const card = within(progress).getByRole("link", { name: "Sent back" }).closest("article")!;
		expect(within(card).getByText("QA: changes required")).toBeInTheDocument();
	});

	it("refuses a drop onto QA and treats a QA card's drop on Done as completing it", () => {
		expect(planDrop(quick, "qa", NOW)).toEqual({
			kind: "refuse",
			reason: "QA starts when the holder marks it done: B4 cannot be moved there.",
		});
		expect(planDrop(reviewing, "ongoing", NOW)).toMatchObject({ kind: "refuse" });
		expect(planDrop(reviewing, "done", NOW)).toEqual({ kind: "complete" });
		expect(planDrop(reviewing, "qa", NOW)).toEqual({ kind: "none" });
	});
});

describe("card figures", () => {
	it("shows step progress with a bar, time in state, tokens and cost, and a quick badge", () => {
		render(<BoardView index={indexBacklog(snapshot)} params={{}} setParams={() => {}} />);
		const card = screen.getByRole("link", { name: "Build the column" }).closest("article")!;
		expect(within(card).getByText("3/5")).toBeInTheDocument();
		const bar = within(card).getByRole<HTMLProgressElement>("progressbar", { name: "Steps done" });
		expect([bar.value, bar.max]).toEqual([3, 5]);
		expect(within(card).getByText("2h in progress")).toBeInTheDocument();
		expect(within(card).getByText("12.3k tok · $0.42")).toBeInTheDocument();
		const qaCard = screen.getByRole("link", { name: "Under review" }).closest("article")!;
		expect(within(qaCard).getByText("6m in QA")).toBeInTheDocument();
		const quickCard = screen.getByRole("link", { name: "Fix a typo" }).closest("article")!;
		expect(within(quickCard).getByText("quick")).toBeInTheDocument();
	});

	it("marks a card that has been in progress for over a day", () => {
		const old = snapshotItem("B9", {
			title: "Old claim",
			state: "ongoing",
			assigneeLive: true,
			metrics: { since: NOW - 30 * HOUR, spans: [] },
		});
		render(<BoardView index={indexBacklog({ ...snapshot, items: [old] })} params={{}} setParams={() => {}} />);
		const card = screen.getByRole("link", { name: "Old claim" }).closest("article")!;
		expect(within(card).getByText("1d6h in progress")).toHaveClass("is-aging");
	});

	it("writes tokens and money compactly", () => {
		expect([950, 1_234, 12_345, 412_000, 1_250_000].map(compactTokens)).toEqual([
			"950",
			"1.2k",
			"12.3k",
			"412k",
			"1.3M",
		]);
		expect([money(0.004, false), money(0.42, false), money(1.236, true)]).toEqual(["<$0.01", "$0.42", "$1.24+"]);
	});
});

describe("overview", () => {
	it("counts ready, blocked and QA items under the active filters and filters by each count", async () => {
		const user = userEvent.setup();
		let params: Record<string, string> = {};
		const view = render(
			<BoardView index={indexBacklog(snapshot)} params={params} setParams={(next) => (params = next)} />,
		);
		expect(screen.getByRole("button", { name: "1 ready to start" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "1 blocked" })).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "1 in QA" }));
		expect(params).toEqual({ state: "qa" });
		view.rerender(<BoardView index={indexBacklog(snapshot)} params={{ p: "p0" }} setParams={() => {}} />);
		expect(screen.getByRole("button", { name: "0 ready to start" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "1 blocked" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "0 in QA" })).toBeInTheDocument();
	});

	it("filters the board to blocked or QA items", () => {
		const index = indexBacklog(snapshot);
		expect(filterBoard(index, { blocked: "1" }).map((it) => it.ref)).toEqual(["B5"]);
		expect(filterBoard(index, { state: "qa" }).map((it) => it.ref)).toEqual(["B2"]);
	});

	it("shows the newest done cards and folds the older ones behind a button", async () => {
		const user = userEvent.setup();
		const done = Array.from({ length: 23 }, (_, n) =>
			snapshotItem(`B${n + 10}`, { title: `Shipped ${n}`, state: "done", doneAt: NOW - n * HOUR }),
		);
		render(<BoardView index={indexBacklog({ ...snapshot, items: done })} params={{}} setParams={() => {}} />);
		const list = column(/^Done/);
		expect(within(list).getAllByRole("article")).toHaveLength(20);
		expect(within(list).queryByRole("link", { name: "Shipped 22" })).toBeNull();
		expect(within(list).getByText("23")).toHaveClass("count");
		await user.click(within(list).getByRole("button", { name: "Show 3 older" }));
		expect(within(list).getAllByRole("article")).toHaveLength(23);
	});
});

describe("item detail", () => {
	const detailed = snapshotItem("B7", {
		title: "Detailed",
		state: "ongoing",
		assignee: "alex",
		assigneeLive: true,
		tasks: [
			{
				ref: "T12",
				seq: 12,
				rowId: 1,
				goal: "Write schema",
				reason: "",
				state: "done",
				position: 0,
				owner: { kind: "item", ref: "B7" },
				result: "",
				createdAt: 0,
				updatedAt: 0,
				version: 1,
			},
		],
		metrics: {
			spend: spend(1.24, 412_000),
			shared: 0.4,
			since: NOW - 2 * HOUR,
			spans: [
				{ state: "backlog", fromAt: NOW - 50 * HOUR, toAt: NOW - 26 * HOUR },
				{ state: "todo", fromAt: NOW - 26 * HOUR, toAt: NOW - 2 * HOUR },
				{ state: "ongoing", fromAt: NOW - 2 * HOUR, assignee: "alex" },
			],
			byTask: { T12: spend(0.31, 22_000, { activeMs: 22 * MIN }) },
			bySession: { "session-main": spend(0.94, 300_000), "kid-session": spend(0.3, 112_000) },
			runs: [
				{
					agentId: "kid-1",
					profile: "implementer",
					startedAt: NOW - 14 * MIN,
					fresh: 112_000,
					cost: 0.296,
					unpriced: false,
					live: true,
				},
				{
					agentId: "kid-0",
					profile: "researcher",
					startedAt: NOW - 60 * MIN,
					endedAt: NOW - 5 * MIN,
					endReason: "done",
					fresh: 40_000,
					cost: 0.12,
					unpriced: true,
				},
			],
		},
	});
	const index = indexBacklog({ ...snapshot, items: [detailed] });

	it("shows time per state, spend with the shared bound, per-session spend and the runs", () => {
		render(<ItemDetail item={detailed} index={index} onClose={() => {}} />);
		const section = screen.getByRole("region", { name: "Time and spend" });
		const time = within(section).getByRole("list", { name: "Time per state" });
		expect(within(time).getByText("In progress").parentElement).toHaveTextContent("In progress 2h (active 38m)");
		expect(within(time).getByText("To do").parentElement).toHaveTextContent("To do 1d");
		expect(within(time).getByText("Backlog").parentElement).toHaveTextContent("Backlog 1d");
		expect(within(section).getByText(/\$1\.24 · 412k fresh tok \(88% cached\) · 63 req/)).toBeInTheDocument();
		expect(within(section).getByText("+ up to $0.40 shared")).toBeInTheDocument();
		const sessions = within(section).getByRole("table", { name: "Spend per session" });
		expect(within(sessions).getByText("session-main").closest("tr")).toHaveTextContent("300k");
		const runs = screen.getByRole("table", { name: "Runs" });
		const live = within(runs).getByText("kid-1").closest("tr")!;
		expect(live).toHaveTextContent("implementer");
		expect(live).toHaveTextContent("running 14m");
		expect(live).toHaveTextContent("$0.30 live");
		const ended = within(runs).getByText("kid-0").closest("tr")!;
		expect(ended).toHaveTextContent("done 5m ago after 55m");
		expect(ended).toHaveTextContent("$0.12+");
	});

	it("shows each task's spend and active time", () => {
		render(<ItemDetail item={detailed} index={index} onClose={() => {}} />);
		const tasks = screen.getByRole("list", { name: "Tasks of B7" });
		expect(within(tasks).getByText("22m active · 22k tok · $0.31")).toBeInTheDocument();
	});

	it("lists QA as a stage of the flow with the time spent in each stage", () => {
		render(<ItemFlow item={detailed} now={NOW} />);
		const stages = screen.getAllByRole("listitem").map((stage) => stage.textContent);
		expect(stages).toEqual(["1Backlog1d", "2To do1d", "3In progress2h", "4QA", "5Done"]);
	});

	it("moves a running review's time from In progress to QA instead of counting it twice", () => {
		const times = columnTimes(
			{ ...reviewing, metrics: { ...working.metrics!, spans: [{ state: "ongoing", fromAt: NOW - HOUR }] } },
			NOW,
		);
		expect(times.get("qa")).toBe(6 * MIN);
		expect(times.get("ongoing")).toBe(HOUR - 6 * MIN);
	});

	it("shows the lead time from the first claim to done over every claim, with the claim count", () => {
		const reclaimed = snapshotItem("B8", {
			title: "Reclaimed",
			state: "done",
			// The last claim alone took 1h; from the first claim to done took 1d2h.
			startedAt: NOW - 3 * HOUR,
			doneAt: NOW - 2 * HOUR,
			metrics: {
				spans: [
					{ state: "ongoing", fromAt: NOW - 28 * HOUR, toAt: NOW - 10 * HOUR },
					{ state: "todo", fromAt: NOW - 10 * HOUR, toAt: NOW - 3 * HOUR },
					{ state: "ongoing", fromAt: NOW - 3 * HOUR, toAt: NOW - 2 * HOUR },
					{ state: "done", fromAt: NOW - 2 * HOUR },
				],
			},
		});
		render(
			<ItemDetail item={reclaimed} index={indexBacklog({ ...snapshot, items: [reclaimed] })} onClose={() => {}} />,
		);
		expect(screen.getByText("· lead 1d2h over 2 claims")).toBeInTheDocument();
		expect(screen.queryByText(/took/)).toBeNull();
		expect(screen.getAllByText(/lead 1d2h/)).toHaveLength(1);
	});

	it("falls back to the last claim's time when no state spans were recorded", () => {
		const plain = snapshotItem("B9", { title: "Plain", state: "done", startedAt: NOW - 3 * HOUR, doneAt: NOW - HOUR });
		render(<ItemDetail item={plain} index={indexBacklog({ ...snapshot, items: [plain] })} onClose={() => {}} />);
		expect(screen.getByText("· lead 2h")).toBeInTheDocument();
	});
});
