import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, pressureEpisodes } from "../../../../db/src/api.ts";
import { openAgentDb } from "../../../src/storage/database.ts";
import { tmp } from "../helpers.ts";
import { loopCallKey } from "../../../src/octocode/loop-guard.ts";
import { type Attention, monitorLedgerOf } from "../../../src/octocode/monitor/ledger.ts";
import { type PressureMode, PressureSession } from "../../../src/octocode/monitor/attention/pressure.ts";
import {
	callTarget,
	type StuckEvent,
	StuckDetector,
	registerStuckWatch,
	stuckIn,
} from "../../../src/octocode/monitor/attention/stuck.ts";

const act = (call: string, result = "r", error = false, tool = "bash"): Extract<StuckEvent, { type: "action" }> => ({
	type: "action",
	tool,
	call,
	result,
	error,
});
const talk: StuckEvent = { type: "monologue" };

describe("stuckIn", () => {
	it("finds 6 different calls on one file in a row", () => {
		const read = (n: number, target = "a.ts"): StuckEvent => ({
			...act(`r${n}`, `x${n}`, false, "localFetch"),
			target,
		});
		const five = [1, 2, 3, 4, 5].map((n) => read(n));
		expect(stuckIn(five)).toBeUndefined();
		expect(stuckIn([...five, read(6)])).toEqual({ kind: "rereading", tool: "localFetch" });
		expect(stuckIn([...five, read(6, "b.ts")])).toBeUndefined();
		expect(stuckIn([...five, act("x"), read(7)])).toBeUndefined();
	});
	it("names a call's file only when it names exactly one", () => {
		expect(callTarget({ path: "a.ts" })).toBe("a.ts");
		expect(callTarget({ queries: [{ path: "a.ts" }, { path: "a.ts", ranges: [] }] })).toBe("a.ts");
		expect(callTarget({ queries: [{ path: "a.ts" }, { path: "b.ts" }] })).toBeUndefined();
		expect(callTarget({ queries: [{ matchString: ["x"] }] })).toBeUndefined();
		expect(callTarget({ command: "ls" })).toBeUndefined();
	});
	it("finds 4 identical calls with identical results", () => {
		expect(stuckIn([act("a"), act("a"), act("a")])).toBeUndefined();
		expect(stuckIn([act("a"), act("a"), act("a"), act("a")])).toEqual({ kind: "identical", tool: "bash" });
		expect(stuckIn([act("a"), act("a"), act("a", "other"), act("a")])).toBeUndefined();
	});
	it("finds 3 identical failing calls, whatever the error says", () => {
		expect(stuckIn([act("a", "e1", true), act("a", "e2", true), act("a", "e3", true)])?.kind).toBe("failing");
		expect(stuckIn([act("a", "e1", true), act("b", "e2", true), act("a", "e3", true)])).toBeUndefined();
	});
	it("finds 3 replies that called nothing", () => {
		expect(stuckIn([talk, talk])).toBeUndefined();
		expect(stuckIn([act("a"), talk, talk, talk])).toEqual({ kind: "monologue" });
	});
	it("finds 6 alternating calls", () => {
		const events = [act("a"), act("b"), act("a"), act("b"), act("a"), act("b")];
		expect(stuckIn(events)?.kind).toBe("alternating");
		expect(stuckIn(events.slice(1))).toBeUndefined();
		expect(stuckIn([act("a"), act("b"), act("a"), act("b"), act("a"), act("c")])).toBeUndefined();
	});
});

describe("StuckDetector", () => {
	it("reports a streak once, ends it when the tail changes, and restarts after progress", () => {
		const detector = new StuckDetector();
		const started = [1, 2, 3, 4].map(() => detector.record(act("a")).started);
		expect(started.filter(Boolean)).toHaveLength(1);
		expect(detector.record(act("a"))).toEqual({});
		expect(detector.record(act("b")).ended).toBeDefined();
		detector.progress();
		expect([1, 2, 3].map(() => detector.record(act("a", "r", true)).started).filter(Boolean)).toHaveLength(1);
	});
	it("keeps only the last 20 events", () => {
		const detector = new StuckDetector();
		for (let index = 0; index < 30; index++) detector.record(act(`c${index}`, `r${index}`));
		expect(detector.record(act("x")).started).toBeUndefined();
	});
});

let agent: AgentDb;
let file: string;
beforeEach(() => {
	file = path.join(tmp(), "workspace.db");
	agent = openAgentDb(file);
});
afterEach(() => agent.close());

function harness(mode: PressureMode) {
	let db = () => agent.db;
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const sent: Array<{ content: string; display?: boolean }> = [];
	const escalated: string[] = [];
	const alerts: Attention[] = [];
	const api = {
		bus: { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler) },
		session: { sendMessage: (message: { content: string; display?: boolean }) => void sent.push(message) },
	};
	// `attend` records in the ledger of the api it is given; the session publishes to the same one.
	const ledger = monitorLedgerOf(api);
	ledger.subscribe((alert) => alerts.push(alert));
	const pressure = new PressureSession({
		workspaceId: "w1",
		sessionId: "s1",
		db: () => db(),
		mode: () => mode,
		ledger,
	});
	registerStuckWatch(api as never, {
		callKey: loopCallKey,
		session: () => pressure,
		agentId: () => "child-1",
		escalate: (text) => void escalated.push(text),
	});
	let id = 0;
	const call = async (tool: string, args: unknown, content: string, isError = false) => {
		const toolCallId = `c${id++}`;
		await handlers.get("tool_execution_start")?.({ toolCallId, toolName: tool, args }, {});
		await handlers.get("message_end")?.(
			{
				message: {
					role: "toolResult",
					toolCallId,
					toolName: tool,
					isError,
					content: [{ type: "text", text: content }],
				},
			},
			{},
		);
	};
	const reply = () =>
		handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text: "hm" }] } }, {});
	return {
		useDb: (next: () => typeof agent.db) => void (db = next),
		handlers,
		sent,
		escalated,
		alerts,
		ledger,
		pressure,
		call,
		reply,
	};
}

describe("registerStuckWatch", () => {
	it("records a streak in shadow without telling the model or anyone, naming only the tool", async () => {
		const h = harness("shadow");
		for (let index = 0; index < 5; index++) await h.call("bash", { command: "yarn test" }, "SECRET-OUTPUT");
		expect(h.sent).toEqual([]);
		expect(h.escalated).toEqual([]);
		expect(h.alerts).toHaveLength(1);
		expect(h.alerts[0]).toMatchObject({
			rule: "stuck",
			alertKind: "pressure",
			wakes: false,
			mode: "shadow",
			subject: "bash",
		});
		expect(JSON.stringify(h.alerts)).not.toContain("SECRET-OUTPUT");
		expect(pressureEpisodes.list(agent.db, "w1", "stuck")).toHaveLength(1);
	});

	it("sends one fixed hidden note in on mode that quotes no output, and escalates the second streak once", async () => {
		const h = harness("on");
		for (let index = 0; index < 4; index++) await h.call("bash", { command: "yarn test" }, "SECRET-OUTPUT");
		expect(h.sent).toHaveLength(1);
		// The on-mode note is recorded in the ledger like the shadow and escalation readings: once, with its mode and no output.
		await Promise.resolve();
		expect(h.alerts).toHaveLength(1);
		expect(h.alerts[0]).toMatchObject({
			rule: "stuck",
			alertKind: "pressure",
			wakes: false,
			mode: "on",
			subject: "bash",
		});
		expect(JSON.stringify(h.alerts)).not.toContain("SECRET-OUTPUT");
		expect(h.sent[0].display).toBe(false);
		expect(h.sent[0].content).toContain("`bash`");
		expect(h.sent[0].content).not.toContain("SECRET-OUTPUT");
		expect(h.escalated).toEqual([]);
		await h.call("bash", { command: "ls" }, "files");
		for (let index = 0; index < 4; index++) await h.call("bash", { command: "yarn test" }, "SECRET-OUTPUT");
		expect(h.sent).toHaveLength(1);
		expect(h.escalated).toHaveLength(1);
		expect(h.alerts).toHaveLength(2);
		expect(h.escalated[0]).toContain("child-1");
		expect(h.escalated[0]).not.toContain("SECRET-OUTPUT");
		await h.call("bash", { command: "ls" }, "files");
		for (let index = 0; index < 4; index++) await h.call("bash", { command: "yarn test" }, "SECRET-OUTPUT");
		expect(h.escalated).toHaveLength(1);
	});

	it("never counts waits, git status or a rerun after an edit", async () => {
		const h = harness("on");
		for (let index = 0; index < 6; index++) await h.call("bash", { command: "sleep 5" }, "same");
		for (let index = 0; index < 6; index++) await h.call("bash", { command: "git status" }, "same");
		for (let index = 0; index < 5; index++) {
			await h.call("bash", { command: "yarn test" }, "FAIL", true);
			await h.call("file", { path: "a.ts", edits: [{ n: index }] }, "ok");
		}
		for (let index = 0; index < 6; index++) await h.call("notify", { op: "list" }, "same");
		for (let index = 0; index < 6; index++) await h.call("bash", { command: "tail -f build.log" }, "same");
		// The production call key exempts the waits; git status and notify are exempt in the watch itself.
		expect(loopCallKey("bash", { command: "sleep 5" })).toBeUndefined();
		expect(loopCallKey("bash", { command: "wait" })).toBeUndefined();
		expect(h.sent).toEqual([]);
		expect(h.escalated).toEqual([]);
		expect(h.alerts).toEqual([]);
		expect(pressureEpisodes.list(agent.db, "w1", "stuck")).toEqual([]);
		// Control: the same loop with a command that is not a wait is a streak.
		for (let index = 0; index < 4; index++) await h.call("bash", { command: "yarn test" }, "same");
		expect(h.sent).toHaveLength(1);
	});

	it("judges a streak again with the next event when the database refused its first reading", async () => {
		const h = harness("on");
		const other = openAgentDb(file);
		agent.db.exec("BEGIN IMMEDIATE");
		h.useDb(() => other.db);
		try {
			for (let index = 0; index < 4; index++) await h.call("bash", { command: "yarn test" }, "same");
		} finally {
			agent.db.exec("ROLLBACK");
		}
		h.useDb(() => agent.db);
		expect(h.sent).toEqual([]);
		await h.call("bash", { command: "yarn test" }, "same");
		expect(h.sent).toHaveLength(1);
		await h.call("bash", { command: "yarn test" }, "same");
		expect(h.sent).toHaveLength(1);
		other.close();
	});

	it("detects replies that called nothing and does nothing when off", async () => {
		const h = harness("on");
		for (let index = 0; index < 3; index++) await h.reply();
		expect(h.sent).toHaveLength(1);
		const off = harness("off");
		for (let index = 0; index < 5; index++) await off.call("bash", { command: "x" }, "same");
		expect(off.alerts).toEqual([]);
		expect(pressureEpisodes.list(agent.db, "w1", "stuck")).toHaveLength(1);
	});

	it("starts over on a new prompt", async () => {
		const h = harness("on");
		for (let index = 0; index < 3; index++) await h.call("bash", { command: "x" }, "same");
		await h.handlers.get("before_agent_start")?.({}, {});
		await h.call("bash", { command: "x" }, "same");
		expect(h.sent).toEqual([]);
	});
});
