import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClientUi } from "../src/modes/rust-tui/session-ui.ts";

type Sent = { key: string; lines: string[] | undefined; placement?: string };

function harness() {
	const frames: TerminalHostFrame[] = [];
	const client = createClientUi({
		send: (frame) => frames.push(frame),
		pending: new Map(),
		signal: new AbortController().signal,
		keybindings: () => ({}) as never,
		holds: new Map(),
		setStatus: () => {},
		setFooterState: () => {},
		pickSession: async () => undefined,
		page: async () => undefined,
		setTheme: () => ({ success: true }),
	});
	const widgets = (): Sent[] =>
		frames.flatMap((frame) => {
			if (frame.type !== "ui.request" || frame.request.method !== "setWidget") return [];
			const { widgetKey, widgetLines, widgetPlacement } = frame.request;
			return [{ key: widgetKey, lines: widgetLines, ...(widgetPlacement ? { placement: widgetPlacement } : {}) }];
		});
	return { client, widgets };
}

describe("component widgets in the Rust UI", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("renders a factory widget host-side and sends its lines with the placement", () => {
		const { client, widgets } = harness();
		client.ui.setWidget("team", () => ({ render: (width: number) => [`width ${width}`], invalidate: () => {} }), {
			placement: "belowEditor",
		});
		expect(widgets()).toEqual([{ key: "team", lines: ["width 98"], placement: "belowEditor" }]);
	});

	it("renders again at the client's width after a terminal.size frame", async () => {
		const { client, widgets } = harness();
		client.ui.setWidget("team", () => ({ render: (width: number) => [`width ${width}`], invalidate: () => {} }));
		await client.extension.handle({ type: "terminal.size", columns: 60, rows: 20 });
		await vi.advanceTimersByTimeAsync(500);
		// The client pads one column on each side, so widgets render to the inner width.
		expect(widgets().at(-1)?.lines).toEqual(["width 58"]);
	});

	it("re-renders on requestRender, coalescing a burst into the latest lines", async () => {
		const { client, widgets } = harness();
		let rows = ["a"];
		let request = () => {};
		client.ui.setWidget("team", (tui) => {
			request = () => tui.requestRender();
			return { render: () => rows, invalidate: () => {} };
		});
		for (const next of ["b", "c", "d"]) {
			rows = [next];
			request();
		}
		await vi.advanceTimersByTimeAsync(500);
		expect(widgets().map((w) => w.lines?.[0])).toEqual(["a", "d"]);
		// Unchanged lines send nothing.
		request();
		await vi.advanceTimersByTimeAsync(500);
		expect(widgets()).toHaveLength(2);
	});

	it("disposes the component and removes the widget on undefined, on replacement and on clear", () => {
		const { client, widgets } = harness();
		let disposed = 0;
		const factory = () => ({ render: () => ["x"], invalidate: () => {}, dispose: () => disposed++ });
		client.ui.setWidget("team", factory);
		client.ui.setWidget("team", undefined);
		expect(disposed).toBe(1);
		expect(widgets().at(-1)).toEqual({ key: "team", lines: undefined });
		client.ui.setWidget("team", factory);
		client.ui.setWidget("team", ["plain"]);
		expect(disposed).toBe(2);
		client.ui.setWidget("phase", factory);
		client.clearWidgets();
		expect(disposed).toBe(3);
		expect(widgets().at(-1)).toEqual({ key: "phase", lines: undefined });
	});

	it("sends nothing from a render that arrives after the widget was removed", async () => {
		const { client, widgets } = harness();
		let request = () => {};
		client.ui.setWidget("team", (tui) => {
			request = () => tui.requestRender();
			return { render: () => ["x"], invalidate: () => {} };
		});
		request();
		client.ui.setWidget("team", undefined);
		const before = widgets().length;
		await vi.advanceTimersByTimeAsync(500);
		expect(widgets()).toHaveLength(before);
	});

	it("hands a client click on a widget line to the component as a left click on that row", async () => {
		const { client, widgets } = harness();
		const clicks: Array<{ y: number; type: string; button: string }> = [];
		let open = false;
		let request = () => {};
		client.ui.setWidget("team", (tui) => {
			request = () => tui.requestRender();
			return {
				render: () => (open ? ["row", "detail"] : ["row"]),
				invalidate: () => {},
				handleMouse: (event: { y: number; type: string; button: string }) => {
					clicks.push({ y: event.y, type: event.type, button: event.button });
					open = !open;
					request();
					return { handled: true };
				},
			};
		});
		await client.extension.handle({ type: "widget.click", key: "team", line: 0 });
		await vi.advanceTimersByTimeAsync(500);
		expect(clicks).toEqual([{ y: 0, type: "click", button: "left" }]);
		expect(widgets().at(-1)?.lines).toEqual(["row", "detail"]);
	});

	it("ignores a click on a widget that is gone or a plain lines widget", async () => {
		const { client, widgets } = harness();
		client.ui.setWidget("plain", ["a"]);
		const before = widgets().length;
		await client.extension.handle({ type: "widget.click", key: "plain", line: 0 });
		await client.extension.handle({ type: "widget.click", key: "none", line: 0 });
		expect(widgets()).toHaveLength(before);
	});
});

describe("notices that are also warnings in the Rust UI", () => {
	const notices = (frames: TerminalHostFrame[]) =>
		frames.flatMap((frame) =>
			frame.type === "ui.request" && frame.request.method === "notify" ? [frame.request.message] : [],
		);

	function notifyHarness() {
		const frames: TerminalHostFrame[] = [];
		const client = createClientUi({
			send: (frame) => frames.push(frame),
			pending: new Map(),
			signal: new AbortController().signal,
			keybindings: () => ({}) as never,
			holds: new Map(),
			setStatus: () => {},
			setFooterState: () => {},
			pickSession: async () => undefined,
			page: async () => undefined,
			setTheme: () => ({ success: true }),
		});
		return { client, frames };
	}

	it("lists a warning in the warnings summary only, never again in the transcript", () => {
		const { client, frames } = notifyHarness();
		client.ui.notify("3 items are off", "warning", {
			id: "security:off",
			source: "security",
			severity: "warning",
			title: "3 items are off until checked",
			detail: [],
		});
		expect(notices(frames)).toEqual([]);
	});

	it("still prints a plain notice into the transcript", () => {
		const { client, frames } = notifyHarness();
		client.ui.notify("Saved", "info");
		expect(notices(frames)).toEqual(["Saved"]);
	});
});
