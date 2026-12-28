import { afterEach, describe, expect, it, vi } from "vitest";
import { setToolInterruptShown, toolInterruptShown } from "../../src/core/application/interrupted-tools.ts";
import { initTheme } from "../../src/theme/theme.ts";
import { registerTurnLine, TURN_LINE_TYPE, turnLineText } from "../../src/octocode/ui/turn-line.ts";
import { fakeCtx, fakeHost, rendered, theme } from "./fake-host.ts";

afterEach(() => {
	vi.useRealTimers();
	setToolInterruptShown(false);
});

describe("turn line", () => {
	it("writes the duration and tool count in the one duration format", () => {
		expect(turnLineText({ ms: 62_000, tools: 5 })).toBe("✻ Worked 1m02s · 5 tools");
		expect(turnLineText({ ms: 4_000, tools: 1 })).toBe("✻ Worked 4s · 1 tool");
		expect(turnLineText({ ms: 12_000, tools: 0 })).toBe("✻ Worked 12s");
		expect(turnLineText({ ms: "x" })).toBeUndefined();
		expect(turnLineText(undefined)).toBeUndefined();
	});

	it("adds agents, cost and cache, and leaves out what is zero or unknown", () => {
		expect(turnLineText({ ms: 52_000, tools: 7, agents: 3, cost: 4.123, cache: 61 })).toBe(
			"✻ Worked 52s · 7 tools · 3 agents · ≈$4.12 · cache 61%",
		);
		expect(turnLineText({ ms: 52_000, tools: 7, cache: 79 })).toBe("✻ Worked 52s · 7 tools · cache 79%");
		expect(turnLineText({ ms: 52_000, tools: 7, cache: 80 })).toBe("✻ Worked 52s · 7 tools");
		expect(turnLineText({ state: "done", ms: 5_000, open: ["B1"] })).toBe("● Done 5s · 1 item still open");
		expect(turnLineText({ state: "done", ms: 5_000, open: ["B1", "B2", 3] })).toBe("● Done 5s · 2 items still open");
		expect(turnLineText({ ms: 5_000, tools: 0, agents: 1, cost: 0.004 })).toBe("✻ Worked 5s · 1 agent · ≈$<0.01");
		expect(turnLineText({ ms: 5_000, tools: 2, agents: 0, cost: 0, cache: 0, unpriced: true })).toBe(
			"✻ Worked 5s · 2 tools",
		);
		expect(turnLineText({ ms: 5_000, cost: 1, unpriced: true })).toBe("✻ Worked 5s · ≈$1.00 + n/a");
		expect(turnLineText({ ms: 5_000, tools: "x", agents: -1, cost: "y", cache: NaN })).toBe("✻ Worked 5s");
	});

	async function run(ms: number, tools: number, options: { hasUI?: boolean } = {}) {
		vi.useFakeTimers({ now: 10_000 });
		const fake = fakeHost();
		registerTurnLine(fake.api);
		const ctx = fakeCtx({ cwd: "/x", ...options });
		await fake.emit("agent_start", {}, ctx);
		for (let index = 0; index < tools; index++)
			await fake.emit("tool_execution_start", { toolCallId: `t${index}`, toolName: "bash" }, ctx);
		await fake.emit("tool_execution_start", { toolCallId: "t/nested", parentToolCallId: "t0" }, ctx);
		vi.setSystemTime(10_000 + ms);
		await fake.emit("agent_end", { messages: [] }, ctx);
		await fake.emit("agent_settled", { aborted: false }, ctx);
		return fake;
	}

	it("appends one entry, outside the model's context, when a run took 3 s or used a tool", async () => {
		expect((await run(62_000, 5)).entries).toEqual([
			{ customType: TURN_LINE_TYPE, data: { state: "done", ms: 62_000, tools: 5, text: "● Done 1m02s · 5 tools" } },
		]);
		expect((await run(1_000, 2)).entries).toHaveLength(1);
		expect((await run(3_000, 0)).entries).toHaveLength(1);
	});

	it("stays quiet for a quick tool-free run and for headless runs", async () => {
		expect((await run(2_900, 0)).entries).toEqual([]);
		expect((await run(60_000, 3, { hasUI: false })).entries).toEqual([]);
	});

	it("draws the entry as one dim line, and nothing for malformed data", async () => {
		initTheme("dark", false);
		const fake = await run(5_000, 2);
		const render = fake.renderers.get(TURN_LINE_TYPE);
		const entry = (data: unknown) => ({ type: "custom", customType: TURN_LINE_TYPE, data });
		expect(rendered(render(entry({ ms: 5_000, tools: 2 }), { expanded: false }, theme))).toBe(" ✻ Worked 5s · 2 tools");
		expect(render(entry({ ms: "bad" }), { expanded: false }, theme)).toBeUndefined();
	});

	it("notes a tool that ended under an interrupt, and forgets it at the next run", async () => {
		const fake = fakeHost();
		registerTurnLine(fake.api);
		const ctx = fakeCtx({ cwd: "/x" });
		const aborted = new AbortController();
		const live = { ...ctx, signal: aborted.signal } as never;
		await fake.emit("agent_start", {}, live);
		await fake.emit("tool_execution_end", { toolCallId: "a", isError: true }, live);
		expect(toolInterruptShown()).toBe(false);
		aborted.abort();
		await fake.emit("tool_execution_end", { toolCallId: "n", parentToolCallId: "a", isError: true }, live);
		expect(toolInterruptShown()).toBe(false);
		await fake.emit("tool_execution_end", { toolCallId: "a", isError: true }, live);
		expect(toolInterruptShown()).toBe(true);
		await fake.emit("agent_start", {}, live);
		expect(toolInterruptShown()).toBe(false);
	});

	const reply = (usage: Record<string, unknown>) => ({ role: "assistant", usage });
	const usage = (input: number, cacheRead: number, cacheWrite: number, total: number) => ({
		input,
		cacheRead,
		cacheWrite,
		output: 10,
		cost: { total },
	});

	it("writes one line for a run of several segments, summing tools, agents, cost and cache", async () => {
		vi.useFakeTimers({ now: 10_000 });
		const fake = fakeHost();
		registerTurnLine(fake.api);
		const ctx = fakeCtx({ cwd: "/x" });
		const segment = async (tools: number, message: unknown) => {
			await fake.emit("agent_start", {}, ctx);
			for (let index = 0; index < tools; index++)
				await fake.emit("tool_execution_start", { toolCallId: "t", toolName: "bash" }, ctx);
			await fake.emit("message_end", { message }, ctx);
			vi.advanceTimersByTime(10_000);
			await fake.emit("agent_end", { messages: [] }, ctx);
		};
		await segment(2, reply(usage(100, 300, 100, 1)));
		await segment(1, reply(usage(500, 0, 0, 2)));
		await fake.emit(
			"message_end",
			{ message: { role: "custom", details: { id: "inky", usage: usage(1000, 0, 0, 0.5) } } },
			ctx,
		);
		await fake.emit(
			"message_end",
			{ message: { role: "custom", details: { id: "inky", usage: usage(1000, 0, 0, 0.5) } } },
			ctx,
		);
		await fake.emit(
			"message_end",
			{ message: { role: "toolResult", details: { id: "wiry" }, usage: usage(1, 0, 0, 0.25) } },
			ctx,
		);
		expect(fake.entries).toEqual([]);
		await fake.emit("agent_settled", { aborted: false }, ctx);
		// cache: 300 of the main replies' 1000 prompt tokens.
		expect(fake.entries).toEqual([
			{
				customType: TURN_LINE_TYPE,
				data: {
					state: "done",
					ms: 20_000,
					tools: 3,
					agents: 2,
					cost: 4.25,
					costText: "≈$4.25",
					cache: 30,
					text: "● Done 20s · 3 tools · 2 agents · ≈$4.25 · cache 30%",
				},
			},
		]);
	});

	it("waits for a queued message, but an abort ends the run", async () => {
		vi.useFakeTimers({ now: 10_000 });
		const fake = fakeHost();
		registerTurnLine(fake.api);
		let pending = true;
		const ctx = { ...fakeCtx({ cwd: "/x" }), hasPendingMessages: () => pending } as never;
		await fake.emit("agent_start", {}, ctx);
		vi.advanceTimersByTime(4_000);
		await fake.emit("agent_settled", { aborted: false }, ctx);
		expect(fake.entries).toEqual([]);
		await fake.emit("agent_start", {}, ctx);
		vi.advanceTimersByTime(4_000);
		pending = false;
		await fake.emit("agent_settled", { aborted: false }, ctx);
		expect(fake.entries).toEqual([
			{ customType: TURN_LINE_TYPE, data: { state: "done", ms: 8_000, tools: 0, text: "● Done 8s" } },
		]);
		pending = true;
		await fake.emit("agent_start", {}, ctx);
		vi.advanceTimersByTime(4_000);
		await fake.emit("agent_settled", { aborted: true }, ctx);
		expect(fake.entries).toHaveLength(2);
		// A job the user stopped says so, whatever it did.
		expect(fake.entries[1]).toMatchObject({ data: { state: "cancelled", text: "⊘ Cancelled 4s" } });
	});

	it("names the one changed file with its lines, or counts several, and says nothing for a read-only turn", async () => {
		const only = { path: "src/a.ts", plus: 3, minus: 1 };
		expect(
			turnLineText({ state: "done", ms: 5_000, files: { added: 0, modified: 1, deleted: 0, plus: 3, minus: 1, only } }),
		).toBe("● Done 5s · src/a.ts (+3 -1) · /rewind");
		expect(
			turnLineText({ state: "done", ms: 5_000, files: { added: 1, modified: 1, deleted: 1, plus: 9, minus: 2 } }),
		).toBe("● Done 5s · 3 files (+9 -2) · /rewind");
		expect(turnLineText({ state: "done", ms: 5_000 })).toBe("● Done 5s");
		const fake = await run(5_000, 0);
		expect(fake.entries[0]?.data).not.toHaveProperty("files");
	});

	it("sends the one changed file's path, relative to the cwd, in the entry", async () => {
		vi.useFakeTimers({ now: 10_000 });
		const fake = fakeHost();
		registerTurnLine(fake.api);
		const ctx = fakeCtx({ cwd: "/x" });
		await fake.emit("agent_start", {}, ctx);
		await fake.emit(
			"tool_result",
			{
				toolName: "file",
				input: {},
				isError: false,
				details: {
					outcomes: [
						{ ok: true, type: "edit", path: "/x/src/a.ts", diff: "-x\n+y\n+z", receipt: { beforeDigest: "d" } },
					],
				},
			},
			ctx,
		);
		vi.advanceTimersByTime(5_000);
		await fake.emit("agent_end", { messages: [] }, ctx);
		await fake.emit("agent_settled", { aborted: false }, ctx);
		expect(fake.entries[0]?.data).toMatchObject({
			files: { modified: 1, plus: 2, minus: 1, only: { path: "src/a.ts", plus: 2, minus: 1 } },
			text: "● Done 5s · src/a.ts (+2 -1) · /rewind",
		});
	});

	it("sends the state, the changed files and the cost text for the client to compose, with a glyph that is no longer ✻", async () => {
		vi.useFakeTimers({ now: 10_000 });
		const fake = fakeHost();
		registerTurnLine(fake.api);
		const ctx = fakeCtx({ cwd: "/x" });
		await fake.emit("agent_start", {}, ctx);
		const outcome = (type: string, diff: string, beforeDigest: string | null) => ({
			ok: true,
			type,
			path: `${type}.ts`,
			diff,
			receipt: { beforeDigest },
		});
		await fake.emit(
			"tool_result",
			{
				toolName: "file",
				input: {},
				isError: false,
				details: { outcomes: [outcome("write", "+a\n+b", null), outcome("edit", "-x\n+y", "d1")] },
			},
			ctx,
		);
		vi.advanceTimersByTime(5_000);
		await fake.emit("agent_end", { messages: [] }, ctx);
		await fake.emit("agent_settled", { aborted: false }, ctx);
		expect(fake.entries[0]?.data).toMatchObject({
			state: "done",
			files: { added: 1, modified: 1, deleted: 0, plus: 3, minus: 1 },
			text: "● Done 5s · 2 files (+3 -1) · /rewind",
		});
		expect(fake.entries[0]?.data).not.toHaveProperty("files.only");
		expect(turnLineText({ state: "failed", ms: 5_000, open: ["B1"] })).toBe("✗ Failed 5s · 1 item still open");
	});
});
