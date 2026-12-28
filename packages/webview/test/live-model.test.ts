import type { ApplicationSnapshot, ApplicationTool, ToolDisplay } from "@octocodeai/octocode-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	ApplicationProjection,
	activityCard,
	connectionTone,
	EventInterner,
	groupFeed,
	latestProgress,
	mergeEvents,
	runPhase,
	settleToolStarts,
	stripAnsi,
	terminalEntries,
} from "../src/app/live/model.ts";

const session = (overrides: Partial<ApplicationSnapshot> = {}): ApplicationSnapshot => ({
	sessionId: "s",
	messages: [],
	streaming: false,
	steering: [],
	followUp: [],
	receipts: [],
	capabilities: [],
	...overrides,
});

describe("activity cards", () => {
	it("shows the host's typed-result failure while retaining the original child status", () => {
		expect(
			activityCard({
				id: 1,
				at: 0,
				type: "agent.result",
				text: "Checked",
				outcome: "failed",
				details: {
					summary: "Checked",
					body: "Structured result: invalid (schema).",
					status: "done",
					structured: { version: 1, schemaHash: "abc", status: "invalid" },
				},
			}),
		).toMatchObject({ failed: true, tone: "danger", status: "done", body: "Structured result: invalid (schema)." });
	});

	it("titles structured agent results from their summary and flags blocked outcomes", () => {
		const card = activityCard({
			id: 1,
			at: 0,
			type: "agent.result",
			text: "raw",
			details: { summary: "Refactor done", body: "## Notes", status: "blocked", files: ["a.ts"] },
		});
		expect(card).toMatchObject({
			tone: "danger",
			label: "Needs attention",
			title: "Refactor done",
			body: "## Notes",
			files: ["a.ts"],
		});
	});
	it("splits tool output into a title line and body", () => {
		expect(activityCard({ id: 2, at: 0, type: "tool.result", text: "read\nline 1\nline 2" })).toMatchObject({
			tone: "success",
			label: "Tool result",
			title: "read",
			body: "line 1\nline 2",
			files: [],
		});
		expect(activityCard({ id: 3, at: 0, type: "message", text: "Hello" })).toMatchObject({
			tone: "neutral",
			title: "Agent message",
			body: "Hello",
		});
	});
});

describe("application projection", () => {
	it("keeps the order of events that share a time through the feed's sort", () => {
		const events = ["First answer", "read", "Second answer"].map((text, index) => ({
			id: -(index + 1),
			at: 10,
			type: "message",
			text,
		}));
		const feed = mergeEvents({ sessionId: "s", events: [] } as never, events, "s").events;
		expect(feed.map((event) => event.text)).toEqual(["First answer", "read", "Second answer"]);
	});
	it("merges by time, keeps the latest 200, and drops events for another session", () => {
		const domain = {
			sessionId: "s",
			agents: [],
			traffic: [],
			receipts: [],
			events: [{ id: 1, at: 5, type: "session", text: "x" }],
		};
		const app = [{ id: -1, at: 1, type: "message", text: "y" }];
		expect(mergeEvents(domain, app, "s").events.map((event) => event.id)).toEqual([-1, 1]);
		expect(mergeEvents(domain, app, "other").events.map((event) => event.id)).toEqual([1]);
	});
});

describe("connection tone", () => {
	it("classifies transport messages", () => {
		expect(connectionTone("Disconnected · reconnecting…")).toBe("connecting");
		expect(connectionTone("Refreshing session state…")).toBe("connecting");
		expect(connectionTone("Access or protocol expired — reopen /backlog.")).toBe("error");
	});
});

describe("render efficiency", () => {
	it("reuses unchanged event objects so memoized rows skip re-rendering", () => {
		const interner = new EventInterner();
		const first = interner.intern([{ id: 1, at: 0, type: "message", text: "a" }]);
		const second = interner.intern([
			{ id: 1, at: 0, type: "message", text: "a" },
			{ id: 2, at: 1, type: "message", text: "b" },
		]);
		expect(second[0]).toBe(first[0]);
		const third = interner.intern([{ id: 1, at: 0, type: "message", text: "changed" }]);
		expect(third[0]).not.toBe(first[0]);
	});
	it("groups consecutive tool events and summarizes their state", () => {
		const feed = groupFeed([
			{ id: 5, at: 5, type: "message", text: "m" },
			{ id: 4, at: 4, type: "tool.start", text: "grep" },
			{ id: 3, at: 3, type: "tool.result", text: "read" },
			{ id: 2, at: 2, type: "tool.result", text: "edit", outcome: "failed" },
			{ id: 1, at: 1, type: "tool.result", text: "solo" },
			{ id: 0, at: 0, type: "session", text: "s" },
		]);
		expect(feed.map((entry) => entry.kind)).toEqual(["event", "tools", "event"]);
		const group = feed[1];
		expect(group.kind === "tools" && group.summary).toEqual({ total: 4, running: 1, failed: 1, done: 3, notRun: 0 });
		expect(groupFeed([{ id: 1, at: 1, type: "tool.result", text: "solo" }])[0].kind).toBe("event");
	});
});

describe("run phase and thinking", () => {
	it("derives what a running session is doing from its snapshot", () => {
		expect(runPhase(undefined)).toEqual({ kind: "idle" });
		expect(runPhase(session({ streaming: false }))).toEqual({ kind: "idle" });
		expect(
			runPhase(session({ streaming: true, messages: [{ id: "u", role: "user", text: "go", complete: true }] })),
		).toEqual({
			kind: "working",
		});
		expect(
			runPhase(session({ streaming: true, messages: [{ id: "a", role: "assistant", text: "Hel", complete: false }] })),
		).toEqual({ kind: "writing" });
		expect(
			runPhase(
				session({
					streaming: true,
					messages: [{ id: "a", role: "assistant", text: "Hel", complete: false }],
					tools: [{ toolCallId: "t", toolName: "bash", text: "npm test", status: "running" }],
				}),
			),
		).toEqual({ kind: "tool", name: "bash" });
	});
});

describe("terminal transcript", () => {
	it("turns tool events into chronological command entries", () => {
		const entries = terminalEntries([
			{ id: 1, at: 1, type: "message", text: "ignored" },
			{ id: 2, at: 2, type: "tool.result", text: "bash\n\u001b[32mok\u001b[0m 3 tests" },
			{ id: 3, at: 3, type: "tool.result", text: "edit", outcome: "failed" },
			{ id: 4, at: 4, type: "tool.start", text: "grep\naria-modal" },
		]);
		expect(entries).toEqual([
			{ id: 2, at: 2, command: "bash", output: "ok 3 tests", status: "done" },
			{ id: 3, at: 3, command: "edit", output: "", status: "failed" },
			{ id: 4, at: 4, command: "grep", output: "aria-modal", status: "running" },
		]);
	});
	it("strips terminal colour codes without touching other text", () => {
		expect(stripAnsi("\u001b[1;31merror\u001b[0m: [x]")).toBe("error: [x]");
	});
	it("strips OSC hyperlinks and window titles, keeping the link text", () => {
		expect(stripAnsi("\u001b]8;;https://example.com\u001b\\docs\u001b]8;;\u001b\\ here")).toBe("docs here");
		expect(stripAnsi("\u001b]0;title\u0007output")).toBe("output");
	});
});

describe("tool calls as the host really sends them", () => {
	it("never mistakes streamed progress output for arguments (the host sends none with tool.started)", () => {
		const projection = new ApplicationProjection();
		const [started] = projection.update(
			session({ tools: [{ toolCallId: "t", toolName: "bash", text: "", status: "running" }] }),
			1,
		);
		expect(terminalEntries([started])[0]).toMatchObject({ command: "bash", output: "", status: "running" });
		const [progress] = projection.update(
			session({ tools: [{ toolCallId: "t", toolName: "bash", text: "Running 3 tests", status: "running" }] }),
			2,
		);
		expect(terminalEntries([progress])[0]).toMatchObject({
			command: "bash",
			output: "Running 3 tests",
			status: "running",
		});
		const [done] = projection.update(
			session({ tools: [{ toolCallId: "t", toolName: "bash", text: "3 passed", status: "completed" }] }),
			3,
		);
		expect(done.details).not.toHaveProperty("args");
		expect(terminalEntries([done])).toEqual([
			{ id: done.id, at: 1, command: "bash", output: "3 passed", status: "done" },
		]);
	});

	it("pairs each workspace tool.start with its later tool.result so finished calls stop running", () => {
		const events = settleToolStarts([
			{ id: 1, at: 1, type: "tool.start", text: "bash", details: { id: "c1" } },
			{ id: 2, at: 2, type: "tool.start", text: "file", details: { id: "c2" } },
			{ id: 3, at: 3, type: "tool.result", text: "bash failed\nexit 1", outcome: "failed" },
			{ id: 4, at: 4, type: "tool.start", text: "bash", details: { id: "c3" } },
			{ id: 5, at: 5, type: "message", text: "hi" },
		]);
		expect(events.map((event) => event.id)).toEqual([2, 3, 4, 5]);
		expect(terminalEntries(events)).toEqual([
			{ id: 2, at: 2, command: "file", output: "", status: "running" },
			{ id: 3, at: 3, command: "bash", output: "exit 1", status: "failed" },
			{ id: 4, at: 4, command: "bash", output: "", status: "running" },
		]);
		expect(groupFeed([...events].reverse()).find((entry) => entry.kind === "tools")).toMatchObject({
			summary: { total: 3, running: 2, failed: 1, done: 1, notRun: 0 },
		});
	});

	it("titles failed workspace results by tool name and strips colour codes from output", () => {
		const card = activityCard({
			id: 1,
			at: 0,
			type: "tool.result",
			text: "bash failed\n\u001b[31merror\u001b[0m TS2322",
			outcome: "failed",
		});
		expect(card).toMatchObject({ title: "bash", body: "error TS2322", label: "Needs attention" });
	});
});

describe("per-tool rendering", () => {
	it("keeps only the latest progress line per agent instead of flooding the feed", () => {
		const progress = (id: number, agent: string | undefined, text: string) => ({
			id,
			at: id,
			type: "agent.progress",
			text,
			details: agent ? { id: agent, status: "running" } : undefined,
		});
		const events = latestProgress([
			progress(1, "kraken", "→ bash ls"),
			progress(2, "kraken", "→ bash ls"),
			progress(3, "squid", "→ file edit"),
			{ id: 4, at: 4, type: "tool.result", text: "bash\nok" },
			progress(5, "kraken", "→ read a.ts"),
			progress(6, undefined, "waiting for a slot (2 running)"),
			progress(7, undefined, "waiting for a slot (1 running)"),
		]);
		expect(events.map((event) => event.id)).toEqual([3, 4, 5, 7]);
	});
});

describe("tool hints", () => {
	it("labels application tool calls with the host's argument hint", () => {
		const [running] = new ApplicationProjection().update(
			session({ tools: [{ toolCallId: "t", toolName: "bash", hint: "npm test", text: "", status: "running" }] }),
			1,
		);
		expect(terminalEntries([running])[0]).toMatchObject({ command: "bash npm test", output: "" });
		expect(activityCard(running).title).toBe("bash npm test");
	});
	it("carries a workspace start's hint onto the result that settles it", () => {
		const [result] = settleToolStarts([
			{ id: 1, at: 1, type: "tool.start", text: "file", details: { id: "c1", hint: "src/a.ts" } },
			{ id: 2, at: 2, type: "tool.result", text: "file\n1. OK edit src/a.ts", details: { outcomes: [] } },
		]);
		expect(terminalEntries([result])[0]).toMatchObject({ command: "file src/a.ts", output: "1. OK edit src/a.ts" });
		expect(result.details).toEqual({ outcomes: [] });
	});
});

describe("tool names", () => {
	it("shows MCP tools as server/tool, the host's own label for them", () => {
		const [entry] = terminalEntries([
			{ id: 1, at: 1, type: "tool.result", text: "mcp__octocode__localSearch\n3 matches" },
		]);
		expect(entry.command).toBe("octocode/localSearch");
		expect(activityCard({ id: 2, at: 1, type: "tool.result", text: "mcp__my_server__read_doc\nok" }).title).toBe(
			"my_server/read_doc",
		);
	});
});

describe("agent reports in the feed", () => {
	it("renders an agent tool's report as Markdown while other tool output stays literal", () => {
		expect(activityCard({ id: 1, at: 0, type: "tool.result", text: "agent\n## Findings\n- ok" })).toMatchObject({
			markdown: true,
			body: "## Findings\n- ok",
		});
		expect(activityCard({ id: 2, at: 0, type: "tool.result", text: "bash\n# not a heading" }).markdown).toBe(false);
	});
});

describe("exploration batching", () => {
	const tool = (
		id: string,
		display: Partial<ToolDisplay> | undefined,
		extra: Partial<ApplicationTool> = {},
	): ApplicationTool => ({
		toolCallId: id,
		toolName: `t${id}`,
		text: "x",
		status: "completed",
		...(display && { display: { title: id, blocks: [], ...display } }),
		...extra,
	});
	const feed = (tools: ApplicationTool[]) => new ApplicationProjection().update(session({ tools }), 1);

	it("coalesces 2+ read-only calls into one exploration with the summed duration", () => {
		const entries = groupFeed(
			feed([
				tool("a", { kind: "read" }, { durationMs: 20 }),
				tool("b", { kind: "search" }, { durationMs: 30 }),
				tool("c", { kind: "fetch" }, { durationMs: 5 }),
			]),
		);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			kind: "tools",
			summary: { total: 3, batchKind: "explore", durationMs: 55 },
		});
	});

	it("keeps edits, failures and waits out of the exploration", () => {
		const entries = groupFeed(
			feed([
				tool("a", { kind: "read" }),
				tool("b", { kind: "read" }),
				tool("c", { kind: "edit" }),
				tool("d", { kind: "read" }, { status: "failed" }),
				tool("e", { kind: "read", state: "waiting" }),
			]),
		);
		expect(entries[0]).toMatchObject({ summary: { total: 2, batchKind: "explore" } });
		expect(entries[1]).toMatchObject({ kind: "tools", summary: { total: 3 } });
		expect(entries[1].kind === "tools" && entries[1].summary.batchKind).toBeUndefined();
	});

	it("does not batch a single read", () => {
		expect(groupFeed(feed([tool("a", { kind: "read" })]))[0].kind).toBe("event");
	});

	it("keeps tool.update events with running status counted as running", () => {
		const entries = groupFeed([
			{ id: 1, at: 1, type: "tool.update", text: "read", tool: tool("a", { kind: "read" }, { status: "running" }) },
			{ id: 2, at: 2, type: "tool.result", text: "read", tool: tool("b", { kind: "read" }, { status: "completed" }) },
		]);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			kind: "tools",
			summary: { total: 2, running: 1, done: 1, batchKind: "explore" },
		});
	});
});

describe("EventInterner", () => {
	it("returns an identical object without serializing it again", () => {
		const interner = new EventInterner();
		const event = { id: 1, at: 1, type: "message", text: "a" } as never;
		const [first] = interner.intern([event]);
		const spy = vi.spyOn(JSON, "stringify");
		const [second] = interner.intern([event]);
		expect(second).toBe(first);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});
});

it("follows the latest typed block instead of the combined text", () => {
	const phase = (content: NonNullable<ApplicationSnapshot["messages"][number]["content"]>, complete = false) =>
		runPhase(
			session({ streaming: true, messages: [{ id: "m", role: "assistant", text: "Checking", content, complete }] }),
		).kind;
	const summary = { type: "thinking", id: "b", text: "Checking" } as const;
	expect(phase([summary])).toBe("thinking");
	expect(phase([{ ...summary, redacted: true }])).toBe("working");
	expect(phase([summary, { type: "text", id: "a", text: "" }])).toBe("working");
	expect(phase([summary, { type: "text", id: "a", text: "5 seconds" }])).toBe("writing");
	expect(phase([summary], true)).toBe("idle");
});
