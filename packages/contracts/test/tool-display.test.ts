import { expect, it } from "vitest";
import { knownToolDisplayBlock, parseApplicationFrame, toolDisplayText, type ToolDisplay } from "../src/index.ts";

const display: ToolDisplay = {
	title: "Bash",
	summary: "npm test",
	meta: ["background"],
	reason: "Run the tests",
	outcome: { text: "exit 0 · 2 lines" },
	blocks: [
		{ type: "output", text: "ok 1\nok 2", exitCode: 0 },
		{ type: "chart", text: "3 passed, 0 failed" },
	],
};

it("accepts a frame whose display holds a block type this version does not know, and shows its text", () => {
	const frame = parseApplicationFrame({
		protocolVersion: 1,
		cursor: { sessionId: "s", epoch: "e", sequence: 1 },
		at: 1,
		type: "event",
		event: { type: "tool.completed", toolCallId: "t", toolName: "bash", display },
	});
	expect(frame).toBeDefined();
	expect(knownToolDisplayBlock(display.blocks[0])?.type).toBe("output");
	expect(knownToolDisplayBlock(display.blocks[1])).toBeUndefined();
	expect(toolDisplayText(display)).toBe(
		"Bash(npm test) · background\n↳ Run the tests\n⎿ exit 0 · 2 lines\nok 1\nok 2\n3 passed, 0 failed",
	);
});

it("treats a known block type with a wrong shape as unknown, so a view never reads missing fields", () => {
	expect(knownToolDisplayBlock({ type: "diff", text: "a.ts +1" })).toBeUndefined();
});

it("validates structured rich blocks matching octocode-tui serde shapes and keeps toolDisplayText on .text", () => {
	const richBlocks: ToolDisplay["blocks"] = [
		{
			type: "table",
			text: "a  b\n-  -\n1  2",
			header: ["a", "b"],
			rows: [["1", "2"]],
			align: ["right", "right"],
			selected: 0,
		},
		{
			type: "tree",
			text: "root\n└─ child",
			nodes: [
				{
					label: "root",
					detail: "2 items",
					state: "running",
					tone: "normal",
					collapsed: false,
					children: [{ label: "child", state: "done", tone: "success" }],
				},
			],
		},
		{
			type: "gauge",
			text: "5h 42%",
			label: "5h",
			ratio: 0.42,
			tone: "warning",
			line: true,
		},
		{
			type: "sparkline",
			text: "1, -, 3",
			values: [1, null, 3],
			max: 10,
			tone: "success",
		},
		{
			type: "barChart",
			text: "a: 2",
			horizontal: true,
			groups: [{ label: "g1", bars: [{ label: "a", value: 2, tone: "normal" }] }],
		},
		{
			type: "chart",
			text: "s: 2 pts",
			kind: "line",
			series: [
				{
					name: "s",
					points: [
						[0, 1],
						[1, 2],
					],
					tone: "success",
				},
			],
			x: { title: "t", bounds: [0, 10] },
			y: { title: "v", bounds: [0, 5] },
			marker: "braille",
		},
		{
			type: "canvas",
			text: "line (0,0)-(1,1)",
			x: [0, 10],
			y: [0, 10],
			marker: "dot",
			shapes: [
				{ shape: "points", points: [[1, 2]], tone: "warning" },
				{ shape: "line", x1: 0, y1: 0, x2: 1, y2: 1, tone: "error" },
				{ shape: "rectangle", x: 1, y: 1, width: 4, height: 3 },
				{ shape: "circle", x: 5, y: 5, radius: 2 },
				{ shape: "text", x: 1, y: 9, text: "label", tone: "muted" },
			],
		},
	];

	for (const block of richBlocks) {
		expect(knownToolDisplayBlock(block)).toEqual(block);
	}

	const richDisplay: ToolDisplay = { title: "Rich", blocks: richBlocks };
	const frame = parseApplicationFrame({
		protocolVersion: 1,
		cursor: { sessionId: "s", epoch: "e", sequence: 2 },
		at: 2,
		type: "event",
		event: { type: "tool.completed", toolCallId: "t2", toolName: "render", display: richDisplay },
	});
	expect(frame).toBeDefined();
	expect(toolDisplayText(richDisplay)).toBe(["Rich", ...richBlocks.map((block) => block.text)].join("\n"));
});

it("falls back to undefined for malformed rich blocks", () => {
	const malformed: ToolDisplay["blocks"] = [
		{ type: "table", text: "missing rows" },
		{ type: "table", text: "bad align", rows: [["1"]], align: ["justify"] } as unknown as ToolDisplay["blocks"][number],
		{ type: "table", text: "neg selected", rows: [["1"]], selected: -1 } as unknown as ToolDisplay["blocks"][number],
		{ type: "tree", text: "missing nodes" },
		{
			type: "tree",
			text: "bad child",
			nodes: [{ label: "root", children: [{ detail: "missing label" }] }],
		} as unknown as ToolDisplay["blocks"][number],
		{ type: "gauge", text: "missing ratio" },
		{ type: "gauge", text: "string ratio", ratio: "0.5" } as unknown as ToolDisplay["blocks"][number],
		{ type: "sparkline", text: "missing values" },
		{ type: "sparkline", text: "neg value", values: [-1] } as unknown as ToolDisplay["blocks"][number],
		{ type: "barChart", text: "missing groups" },
		{
			type: "barChart",
			text: "neg bar",
			groups: [{ bars: [{ label: "a", value: -2 }] }],
		} as unknown as ToolDisplay["blocks"][number],
		{ type: "chart", text: "missing series" },
		{
			type: "chart",
			text: "bad marker",
			series: [{ name: "s", points: [[0, 1]] }],
			marker: "star",
		} as unknown as ToolDisplay["blocks"][number],
		{ type: "canvas", text: "missing shapes" },
		{
			type: "canvas",
			text: "unknown shape",
			shapes: [{ shape: "triangle", x: 0, y: 0 }],
		} as unknown as ToolDisplay["blocks"][number],
	];

	for (const block of malformed) {
		expect(knownToolDisplayBlock(block)).toBeUndefined();
	}
});
