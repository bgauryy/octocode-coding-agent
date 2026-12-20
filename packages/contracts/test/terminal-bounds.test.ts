import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	TerminalFooterStateSchema,
	TerminalHostSettingsSchema,
	TerminalStartupSchema,
	U16_MAX,
	U32_MAX,
	U64_MAX,
} from "../src/terminal-client.ts";
import { TerminalAskViewSchema, TerminalUiRequestSchema } from "../src/terminal-ui-request.ts";

/** Each number the Rust client decodes as an unsigned integer is a whole number in its type's range. */

const interaction = {
	wheelModel: "per-line",
	scrollbar: "auto",
	kitty: true,
	escTimeoutMs: 50,
	pasteTimeoutMs: 50,
	mouseNotices: { on: "on", off: "off", selectionHint: "hint" },
};
const settings = {
	reducedMotion: false,
	screenReader: false,
	showTerminalProgress: false,
	quietStartup: false,
	hideThinkingBlock: false,
	showImages: true,
	imageWidthCells: 60,
	outputPad: 1,
	editorPaddingX: 0,
	autocompleteMaxVisible: 5,
	doubleEscapeAction: "tree",
	treeFilterMode: "default",
	codeBlockIndent: "  ",
	wheelScrollLines: "auto",
	copyOnSelect: true,
	emojiMarks: false,
	toolBands: false,
	surfaceFills: false,
	showHardwareCursor: false,
	externalEditor: "",
	fullscreenExitOutput: "transcript",
	extras: false,
	hover: true,
	frameQueueLimitBytes: null,
	interaction,
};
const footer = {
	usage: { input: 1, cacheRead: 0, output: 2, cost: 0.5, unpriced: false },
	context: { percent: 10.5, window: 200000, compactAt: 160000 },
	planBilled: { replies: 2, cost: 0.1 },
	compactions: 1,
};

describe("terminal wire integer bounds", () => {
	it("accepts the in-range samples", () => {
		expect(Value.Check(TerminalHostSettingsSchema, settings)).toBe(true);
		expect(Value.Check(TerminalFooterStateSchema, footer)).toBe(true);
	});

	it.each([
		["imageWidthCells", U16_MAX + 1],
		["imageWidthCells", 0],
		["imageWidthCells", 1.5],
		["editorPaddingX", U16_MAX + 1],
		["autocompleteMaxVisible", 70000],
		["wheelScrollLines", 2.5],
		["frameQueueLimitBytes", 0.5],
	])("refuses settings.%s = %s", (key, value) => {
		expect(Value.Check(TerminalHostSettingsSchema, { ...settings, [key]: value })).toBe(false);
	});

	it("keeps the settings' upper bounds", () => {
		expect(Value.Check(TerminalHostSettingsSchema, { ...settings, imageWidthCells: U16_MAX })).toBe(true);
		expect(
			Value.Check(TerminalHostSettingsSchema, { ...settings, interaction: { ...interaction, escTimeoutMs: 1.5 } }),
		).toBe(false);
	});

	it.each([
		["usage", { ...footer.usage, input: 1.5 }],
		["usage", { ...footer.usage, output: U64_MAX + 1024 }],
		["usage", { ...footer.usage, cacheWrite: -1 }],
		["context", { ...footer.context, window: 1.5 }],
		["context", { ...footer.context, compactAt: 160000.5 }],
		["planBilled", { replies: 1.5, cost: 0 }],
		["compactions", U32_MAX + 1],
		["compactions", 0.5],
	])("refuses footer %s = %j", (key, value) => {
		expect(Value.Check(TerminalFooterStateSchema, { ...footer, [key]: value })).toBe(false);
	});

	it("refuses fractional or oversized backlog counts", () => {
		const states = { backlog: 1, todo: 0, ongoing: 0, done: 0 };
		const startup = { reason: "startup", hasMessages: false, backlog: { items: states, epics: states, closed: 0 } };
		expect(Value.Check(TerminalStartupSchema, startup)).toBe(true);
		const bad = { ...startup, backlog: { ...startup.backlog, closed: U32_MAX + 1 } };
		expect(Value.Check(TerminalStartupSchema, bad)).toBe(false);
		const fractional = { ...startup, backlog: { ...startup.backlog, items: { ...states, todo: 0.5 } } };
		expect(Value.Check(TerminalStartupSchema, fractional)).toBe(false);
	});

	it("accepts optional checklist items and agents.stopped on TerminalFooterStateSchema", () => {
		expect(
			Value.Check(TerminalFooterStateSchema, {
				...footer,
				agents: { live: 1, done: 2, failed: 0, stopped: 1, mergeReady: 0 },
				checklist: [
					{ id: "T1", label: "Inspect diff", state: "done", kind: "step", detail: "B602" },
					{ id: "sub-1", label: "sub-1: audit", state: "running", kind: "subagent", startedAt: 1000 },
				],
			}),
		).toBe(true);
		expect(
			Value.Check(TerminalFooterStateSchema, {
				...footer,
				checklist: [{ id: "T1", label: "Bad state", state: "bogus", kind: "step" }],
			}),
		).toBe(false);
	});
});

describe("ui.request integer bounds", () => {
	const request = (fields: object) => ({ type: "extension_ui_request", id: "x1", ...fields });
	const confirm = { method: "confirm", title: "t", message: "m" };

	it("takes whole millisecond and second counts", () => {
		expect(Value.Check(TerminalUiRequestSchema, request({ ...confirm, timeout: 5000 }))).toBe(true);
		expect(Value.Check(TerminalUiRequestSchema, request({ method: "setWorkingIndicator", intervalMs: 80 }))).toBe(true);
	});

	it.each([
		["timeout", 1.5],
		["timeout", -1],
		["timeout", U64_MAX + 1],
	])("refuses a confirm with %s = %s", (key, value) => {
		expect(Value.Check(TerminalUiRequestSchema, request({ ...confirm, [key]: value }))).toBe(false);
	});

	it.each([0, 1.5, U64_MAX + 1])("refuses a working indicator interval of %s", (intervalMs) => {
		expect(Value.Check(TerminalUiRequestSchema, request({ method: "setWorkingIndicator", intervalMs }))).toBe(false);
	});
});

describe("ask view integer bounds", () => {
	it("takes whole counts and refuses fractional or oversized ones", () => {
		const ask = (fields: object) => Value.Check(TerminalAskViewSchema, { question: "q", options: [], ...fields });
		expect(ask({ timeoutSeconds: 30, body: { text: "x", previewLines: 5 } })).toBe(true);
		expect(ask({ timeoutSeconds: 1.5 })).toBe(false);
		expect(ask({ timeoutSeconds: U32_MAX + 1 })).toBe(false);
		expect(ask({ body: { text: "x", previewLines: 2.5 } })).toBe(false);
		expect(ask({ body: { text: "x", previewLines: U32_MAX + 1 } })).toBe(false);
	});
});
