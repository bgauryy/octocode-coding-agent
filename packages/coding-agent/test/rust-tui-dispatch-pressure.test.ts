import {
	parseTerminalClientFrame,
	type TerminalClientFrame,
	type TerminalHostFrame,
} from "@octocodeai/octocode-contracts";
import { describe, expect, it, vi } from "vitest";
import { FrameDispatcher } from "../src/modes/rust-tui/dispatch.ts";
import { BackgroundTasks, shareRunningTask } from "../src/modes/rust-tui/tasks.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const submit = (id: string, text = id): TerminalClientFrame => ({ type: "submit", id, text, intent: "send" });
const dialog: TerminalClientFrame = {
	type: "ui.response",
	response: { type: "extension_ui_response", id: "dialog", confirmed: true },
};

describe("bounded terminal dispatch", () => {
	it("bounds waiting submissions while stop and dialog replies still run", async () => {
		const blocked = Promise.withResolvers<void>();
		const seen: TerminalClientFrame[] = [];
		const sent: TerminalHostFrame[] = [];
		const dispatcher = new FrameDispatcher({
			handle: async (frame) => {
				seen.push(frame);
				if (frame.type === "submit") await blocked.promise;
			},
			send: (frame) => sent.push(frame),
			closed: () => false,
			track: () => {},
			overloaded: vi.fn(),
		});
		const tasks = Array.from({ length: 1000 }, (_, index) => dispatcher.dispatch(submit(String(index))));
		await turn();
		expect(seen).toHaveLength(64);
		expect(sent).toHaveLength(936);
		expect(sent.every((frame) => frame.type === "response" && !frame.ok)).toBe(true);
		expect(sent[0]).toMatchObject({ type: "response", id: "64", ok: false });
		await dispatcher.dispatch(dialog);
		await dispatcher.dispatch({ type: "invoke", id: "stop", op: "stopActiveWork", args: [] });
		expect(seen.slice(-2)).toEqual([dialog, { type: "invoke", id: "stop", op: "stopActiveWork", args: [] }]);
		blocked.resolve();
		await Promise.all(tasks);
		await dispatcher.dispatch(submit("after"));
		expect(seen.at(-1)).toEqual(submit("after"));
	});

	it("counts text storage as well as requests and admits one large valid input alone", async () => {
		const blocked = Promise.withResolvers<void>();
		const seen: TerminalClientFrame[] = [];
		const sent: TerminalHostFrame[] = [];
		const dispatcher = new FrameDispatcher({
			handle: async (frame) => {
				seen.push(frame);
				if (frame.type === "settings.set") await blocked.promise;
			},
			send: (frame) => sent.push(frame),
			closed: () => false,
			track: () => {},
			overloaded: vi.fn(),
		});
		const large: TerminalClientFrame = {
			type: "settings.set",
			id: "large",
			key: "test",
			value: "x".repeat(5 * 1024 * 1024),
		};
		expect(parseTerminalClientFrame(large)).toBe(large);
		const first = dispatcher.dispatch(large);
		expect(dispatcher.dispatch(submit("later"))).toBeUndefined();
		await dispatcher.dispatch(dialog);
		expect(sent).toMatchObject([{ type: "response", id: "later", ok: false }]);
		expect(seen.map((frame) => frame.type)).toEqual(["settings.set", "ui.response"]);
		blocked.resolve();
		await first;
	});

	it("releases capacity after a handler fails and does not start work after closing", async () => {
		let closed = false;
		const handle = vi.fn(async () => {
			throw new Error("handler failed");
		});
		const dispatcher = new FrameDispatcher({
			handle,
			send: vi.fn(),
			closed: () => closed,
			track: () => {},
			overloaded: vi.fn(),
		});
		await expect(dispatcher.dispatch(submit("first"))).rejects.toThrow("handler failed");
		await expect(dispatcher.dispatch(submit("second"))).rejects.toThrow("handler failed");
		const closing = dispatcher.dispatch(submit("closing"));
		closed = true;
		await closing;
		expect(handle).toHaveBeenCalledTimes(2);
		expect(dispatcher.dispatch(submit("closed"))).toBeUndefined();
	});

	it("retains the latest state report and bounds even the reserved control work", async () => {
		const blocked = Promise.withResolvers<void>();
		const seen: TerminalClientFrame[] = [];
		const tracked: Promise<void>[] = [];
		const sent: TerminalHostFrame[] = [];
		const overloaded = vi.fn();
		const dispatcher = new FrameDispatcher({
			handle: async (frame) => {
				seen.push(frame);
				await blocked.promise;
			},
			send: (frame) => sent.push(frame),
			closed: () => false,
			track: (task) => tracked.push(task),
			overloaded,
		});
		const tasks = Array.from({ length: 64 }, (_, index) => dispatcher.dispatch(submit(String(index))));
		for (let i = 0; i < 1000; i++) dispatcher.dispatch({ type: "terminal.size", columns: i + 1, rows: 24 });
		expect(sent).toHaveLength(0);
		const controls = Array.from({ length: 16 }, () => dispatcher.dispatch(dialog));
		expect(dispatcher.dispatch(dialog)).toBeUndefined();
		expect(overloaded).toHaveBeenCalledTimes(1);
		blocked.resolve();
		await Promise.all([...tasks, ...controls]);
		await Promise.all(tracked);
		expect(seen.filter((frame) => frame.type === "terminal.size")).toEqual([
			{ type: "terminal.size", columns: 1000, rows: 24 },
		]);
	});

	it("never pretends that an extension key with an id was a refused request", async () => {
		const blocked = Promise.withResolvers<void>();
		const overloaded = vi.fn();
		const sent = vi.fn();
		const dispatcher = new FrameDispatcher({
			handle: () => blocked.promise,
			send: sent,
			closed: () => false,
			track: () => {},
			overloaded,
		});
		const tasks = Array.from({ length: 64 }, (_, index) => dispatcher.dispatch(submit(String(index))));
		dispatcher.dispatch({ type: "panel.key", id: "panel", data: "a" });
		expect(sent).not.toHaveBeenCalled();
		expect(overloaded).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("panel.key") }));
		blocked.resolve();
		await Promise.all(tasks);
	});

	it("bounds deferred state identities and observes a deferred handler failure", async () => {
		const blocked = Promise.withResolvers<void>();
		const report = vi.fn();
		const tasks = new BackgroundTasks(report);
		const overloaded = vi.fn();
		const dispatcher = new FrameDispatcher({
			handle: async (frame) => {
				if (frame.type === "submit") await blocked.promise;
				else throw new Error("deferred state failed");
			},
			send: vi.fn(),
			closed: () => false,
			track: (task) => tasks.track(task),
			overloaded,
		});
		for (let i = 0; i < 64; i++) dispatcher.dispatch(submit(String(i)));
		for (let i = 0; i < 17; i++) dispatcher.dispatch({ type: "panel.size", id: String(i), width: 80, height: 24 });
		expect(overloaded).toHaveBeenCalledTimes(1);
		blocked.resolve();
		await turn();
		await tasks.settle(1000);
		expect(report).toHaveBeenCalledTimes(16);
	});
});

describe("shared terminal background tasks", () => {
	it("waits for work admitted by a completing task", async () => {
		const parent = Promise.withResolvers<void>();
		const child = Promise.withResolvers<void>();
		const tasks = new BackgroundTasks(vi.fn());
		tasks.track(parent.promise.then(() => tasks.track(child.promise)));
		let settled = false;
		const settling = tasks.settle(1000).then(() => {
			settled = true;
		});
		parent.resolve();
		await turn();
		expect(settled).toBe(false);
		child.resolve();
		await settling;
		expect(settled).toBe(true);
	});

	it("tracks a shared drain only once and observes its error", async () => {
		const task = Promise.withResolvers<void>();
		const report = vi.fn();
		const tasks = new BackgroundTasks(report);
		for (let i = 0; i < 1000; i++) tasks.track(task.promise);
		task.reject(new Error("write failed"));
		await tasks.settle(1000);
		expect(report).toHaveBeenCalledTimes(1);
	});

	it("shares an unfinished refresh and permits the next refresh after either outcome", async () => {
		const first = Promise.withResolvers<void>();
		const action = vi
			.fn()
			.mockReturnValueOnce(first.promise)
			.mockRejectedValueOnce(new Error("refresh failed"))
			.mockResolvedValue(undefined);
		const refresh = shareRunningTask(action);
		const a = refresh();
		expect(refresh()).toBe(a);
		expect(action).toHaveBeenCalledTimes(1);
		first.resolve();
		await a;
		await expect(refresh()).rejects.toThrow("refresh failed");
		await refresh();
		expect(action).toHaveBeenCalledTimes(3);
	});
});
