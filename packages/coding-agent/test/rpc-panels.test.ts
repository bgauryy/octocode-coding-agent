import { describe, expect, it } from "vitest";
import { createRpcPanels } from "../src/modes/rpc/rpc-mode/panels.ts";
import { createSessionUI, type PendingUiRequests } from "../src/modes/rpc/rpc-mode/ui-context.ts";

function setup(enabled = true) {
	const records: Array<Record<string, any>> = [];
	const output = (record: object) => void records.push(record as never);
	const panels = createRpcPanels(output);
	const ui = createSessionUI(output, new Map() as PendingUiRequests, enabled ? { panels } : {});
	return { records, panels, ui };
}

describe("RPC ui.custom panels", () => {
	it("opens a panel, routes a key to it and closes with its result", async () => {
		const { records, panels, ui } = setup();
		const seen: string[] = [];
		const result = ui.custom<string>((_tui, _theme, _kb, done) => ({
			render: (width: number) => [`width ${width}`],
			handleInput: (data: string) => {
				seen.push(data);
				if (data === "\r") done("picked");
			},
			invalidate() {},
		}));
		await new Promise((resolve) => setTimeout(resolve, 0));
		const open = records[0] as { method: string; frame: { type: string; id: string; lines: string[] } };
		expect(open).toMatchObject({ type: "extension_ui_request", method: "panel", frame: { type: "panel.open" } });
		const id = open.frame.id;

		await panels.handle({ type: "panel.size", id, width: 40, height: 10 });
		expect(records.at(-1)?.frame).toEqual({ type: "panel.lines", id, lines: ["width 40"] });

		await panels.handle({ type: "panel.key", id, data: "a" });
		await panels.handle({ type: "panel.key", id, data: "\r" });
		expect(seen).toEqual(["a", "\r"]);
		expect(records.at(-1)?.frame).toEqual({ type: "panel.close", id });
		await expect(result).resolves.toBe("picked");
	});

	it("tells the client to watch raw keys and delivers them to the listener", async () => {
		const { records, panels, ui } = setup();
		const heard: string[] = [];
		const off = ui.onTerminalInput((data) => void heard.push(data));
		expect(records[0]?.frame).toEqual({ type: "input.watch", on: true });
		await panels.handle({ type: "input.key", data: "x" });
		expect(heard).toEqual(["x"]);
		off();
		expect(records[1]?.frame).toEqual({ type: "input.watch", on: false });
	});

	it("returns nothing and sends nothing when the client did not opt in", async () => {
		const { records, ui } = setup(false);
		await expect(ui.custom(() => ({ render: () => [], invalidate() {} }))).resolves.toBeUndefined();
		expect(records).toEqual([]);
	});
});
