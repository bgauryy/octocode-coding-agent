import { describe, expect, it } from "vitest";
import { parseRpcPanelClientFrame, parseRpcPanelHostFrame } from "../src/rpc-panel.ts";

describe("RPC panel frames", () => {
	it("accepts the panel host frames and refuses editor frames", () => {
		expect(parseRpcPanelHostFrame({ type: "panel.open", id: "a", lines: ["\x1b[1mhi\x1b[0m"] })).toBeDefined();
		expect(parseRpcPanelHostFrame({ type: "panel.lines", id: "a", lines: [] })).toBeDefined();
		expect(parseRpcPanelHostFrame({ type: "panel.close", id: "a" })).toBeDefined();
		expect(parseRpcPanelHostFrame({ type: "input.watch", on: true })).toBeDefined();
		expect(parseRpcPanelHostFrame({ type: "editor.watch", change: true, complete: false })).toBeUndefined();
		expect(parseRpcPanelHostFrame({ type: "panel.open", id: "", lines: [] })).toBeUndefined();
	});

	it("accepts keys and sizes from the client and refuses the rest", () => {
		expect(parseRpcPanelClientFrame({ type: "panel.key", id: "a", data: "\r" })).toBeDefined();
		expect(parseRpcPanelClientFrame({ type: "panel.size", id: "a", width: 80, height: 24 })).toBeDefined();
		expect(parseRpcPanelClientFrame({ type: "input.key", data: "a" })).toBeDefined();
		expect(parseRpcPanelClientFrame({ type: "panel.size", id: "a", width: 0, height: 24 })).toBeUndefined();
		expect(parseRpcPanelClientFrame({ type: "panel.key", id: "a", data: "x".repeat(65) })).toBeUndefined();
		expect(parseRpcPanelClientFrame({ type: "editor.change", text: "", cursor: 0 })).toBeUndefined();
		expect(parseRpcPanelClientFrame({ type: "panel.key", id: "a", data: "a", extra: 1 })).toBeUndefined();
	});
});
