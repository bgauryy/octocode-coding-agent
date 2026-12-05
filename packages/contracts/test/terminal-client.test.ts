import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { ApplicationCommandSchema } from "../src/application.ts";
import { TerminalExtensionClientFrameSchemas } from "../src/terminal-extension.ts";
import {
	describeTerminalClientFrameError,
	parseTerminalClientFrame,
	parseTerminalHostFrame,
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	TERMINAL_DIALOG_METHODS,
	TERMINAL_RPC_COMMANDS,
	TerminalAppCommandSchema,
	TerminalClientFrameSchema,
	TerminalHostFrameSchema,
	TerminalResponseDataSchemas,
	TerminalTreeDataSchema,
	TerminalRpcCommandSchema,
	TerminalUiRequestSchema,
} from "../src/terminal-client.ts";

const settings = {
	reducedMotion: false,
	screenReader: false,
	showTerminalProgress: false,
	quietStartup: "header",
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
	externalEditor: "vim",
	fullscreenExitOutput: "transcript",
	extras: false,
	hover: true,
	frameQueueLimitBytes: null,
	interaction: {
		wheelModel: "per-line",
		scrollbar: "auto",
		kitty: true,
		escTimeoutMs: 10,
		pasteTimeoutMs: 1000,
		mouseNotices: { on: "Mouse on", off: "Mouse off", selectionHint: "shift+drag" },
	},
};
const meta = {
	type: "host.meta",
	protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION,
	version: "1.3.0",
	cwd: "/w",
	theme: { name: "octocode-dark", appearance: "dark", colors: { accent: "#7aa2f7" } },
	settings,
	keybindings: { "app.tools.expand": ["ctrl+o"] },
	terminal: {
		hyperlinks: true,
		images: false,
		colorMode: "truecolor",
		kittyPlaceholders: false,
	},
};
const footerUsage = { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false };
const appCommand = { id: "tui-1", sessionId: "s1", action: "setThinking", level: "high" };

describe("terminal client frames", () => {
	it("admits the intents the client may send and nothing else", () => {
		const accepted = [
			{ type: "hello", protocol: 2, client: "octocode-tui" },
			{ type: "submit", id: "tui-1", text: "/compact", intent: "send" },
			{ type: "app", id: "tui-1", command: appCommand },
			{ type: "rpc", id: "tui-2", command: { type: "move_queued", queueId: "q1", direction: "up" } },
			{ type: "invoke", id: "tui-3", op: "navigateTree", args: ["e1", { summarize: false }] },
			{ type: "ui.response", response: { type: "extension_ui_response", id: "u1", value: "row", key: "d" } },
			{ type: "sessions.list", id: "tui-4", picker: "u2", scope: "all" },
			{ type: "permission.cycle", id: "tui-5" },
			{ type: "keypress-activity" },
			{ type: "invoke", id: "tui-6", op: "cycleModel", args: [] },
			{ type: "invoke", id: "tui-7", op: "cycleModel", args: ["backward"] },
			{ type: "invoke", id: "tui-8", op: "setEntryLabel", args: ["e1", "before refactor"] },
			{ type: "invoke", id: "tui-9", op: "setEntryLabel", args: ["e1", null] },
			{ type: "settings.list", id: "tui-11", scope: "project" },
			{ type: "settings.set", id: "tui-12", key: "outputPad", value: 0, scope: "project" },
			{
				type: "theme.set",
				id: "tui-13",
				name: "dark",
				auto: { lightTheme: "light", darkTheme: "dark" },
			},
		];
		for (const frame of accepted) expect(parseTerminalClientFrame(frame), JSON.stringify(frame)).toBeDefined();

		const refused = [
			// Typed input never travels as an application prompt or an RPC prompt.
			{ type: "app", id: "tui-1", command: { id: "tui-1", sessionId: "s1", action: "prompt", text: "hi" } },
			{ type: "rpc", id: "tui-1", command: { type: "prompt", message: "hi" } },
			{ type: "rpc", id: "tui-1", command: { type: "delete_sessions", sessionIds: ["a"] } },
			{ type: "invoke", id: "tui-1", op: "reload", args: [] },
			// Legacy names and the old slash frame are gone.
			{ type: "slash", id: "tui-1", line: "/help" },
			{ type: "reference.open", id: "tui-1", target: "https://x.y" },
			{ type: "client.focus", focused: true },
			// No field the contract does not name.
			{ type: "focus", focused: true, extra: 1 },
			{ type: "hello", protocol: 1, client: "octocode-tui" },
			// What nobody sends or reads is gone: the window size, the client's version, attachments and uploads.
			{ type: "hello", protocol: 2, client: "octocode-tui", cols: 80, rows: 24 },
			{ type: "hello", protocol: 2, client: "octocode-tui", version: "0.1.0" },
			{ type: "submit", id: "tui-1", text: "hi", intent: "send", attachments: ["asset-1"] },
			{ type: "asset.upload", id: "tui-1", mimeType: "image/png", data: "iVBORw0KGgo=" },
			{ type: "sessions.list", id: "tui-1", picker: "u2", quick: true },
			{ type: "rpc", id: "tui-1", command: { type: "edit_queued", queueId: "q1", text: "x" } },
			{ type: "rpc", id: "tui-1", command: { type: "cycle_model" } },
			{ type: "rpc", id: "tui-1", command: { type: "get_available_models" } },
			{ type: "rpc", id: "tui-1", command: { type: "get_session_stats" } },
			{ type: "invoke", id: "tui-1", op: "abortBranchSummary", args: [] },
			{ type: "sessions.remove", id: "tui-1", picker: "u2", paths: [] },
			// An operation's arguments are checked with the frame.
			{ type: "invoke", id: "tui-1", op: "cycleModel", args: ["sideways"] },
			{ type: "invoke", id: "tui-1", op: "setEntryLabel", args: ["e1"] },
			{ type: "settings.list", id: "tui-1", scope: "run" },
			{ type: "theme.set", id: "tui-1", name: "dark", auto: { lightTheme: "light" } },
		];
		for (const frame of refused) expect(parseTerminalClientFrame(frame), JSON.stringify(frame)).toBeUndefined();
	});

	it("keeps every app command a valid application command", () => {
		const commands = [
			{ id: "c1", sessionId: "s1", action: "abort", runId: "r1" },
			{ id: "c2", sessionId: "s1", action: "setModel", provider: "openai", modelId: "gpt-x" },
			appCommand,
		];
		for (const command of commands) {
			expect(Value.Check(TerminalAppCommandSchema, command)).toBe(true);
			expect(Value.Check(ApplicationCommandSchema, command)).toBe(true);
		}
	});

	it("lists exactly the allowlisted RPC commands in the schema", () => {
		const types = TerminalRpcCommandSchema.anyOf.map((member) => member.properties.type.const);
		expect(types).toEqual([...TERMINAL_RPC_COMMANDS]);
	});

	it("names the first problem of a refused frame in one line", () => {
		expect(describeTerminalClientFrameError({ type: "frobnicate", id: "x" })).toBe("Unknown frame type frobnicate");
		expect(describeTerminalClientFrameError([])).toBe("expected a JSON object");
		expect(describeTerminalClientFrameError({ type: "submit", id: "x", text: "hi" })).toMatch(
			/^Invalid "submit" frame/,
		);
		expect(describeTerminalClientFrameError({ type: "resync", reason: "overflow" })).toBeUndefined();
	});
});

describe("terminal host frames", () => {
	it("carries the application stream unchanged beside the bridge frames", () => {
		const cursor = { sessionId: "s1", epoch: "e1", sequence: 0 };
		const accepted = [
			{ type: "resync", protocolVersion: 1, cursor, at: 0, reason: "overflow" },
			meta,
			{
				type: "host.queue",
				items: [
					{ id: "held-1", mode: "followUp", text: "later", imageCount: 0, source: "interactive", carried: false },
				],
				compacting: false,
			},
			{ type: "notify", sequence: "\u001b]9;done\u0007" },
			{ type: "ui.dismiss", id: "u1" },
			{ type: "response", id: "tui-1", ok: false, error: "Unknown frame type frobnicate" },
		];
		for (const frame of accepted) expect(parseTerminalHostFrame(frame), JSON.stringify(frame)).toBeDefined();
		const notify = (fields: object) => ({
			type: "ui.request",
			request: { type: "extension_ui_request", id: "n1", method: "notify", message: "Model: gpt-x", ...fields },
		});
		const more = [
			{
				...meta,
				terminal: { ...meta.terminal, multiplexer: { kind: "tmux", passthrough: true, clientTerm: "kitty" } },
			},
			{ type: "report", id: "btw-1", title: "Side question", markdown: "**Question:** why" },
			notify({ owner: "model", link: { url: "https://example.com/models", label: "models" } }),
		];
		for (const frame of more) expect(parseTerminalHostFrame(frame), JSON.stringify(frame)).toBeDefined();
		// A link is an http(s) URL without spaces or controls; anything else is no link.
		expect(parseTerminalHostFrame(notify({ link: { url: "javascript:alert(1)" } }))).toBeUndefined();
		expect(parseTerminalHostFrame(notify({ link: { url: "https://a.b/\u001b]8;;x" } }))).toBeUndefined();
		expect(
			parseTerminalHostFrame({ ...meta, terminal: { ...meta.terminal, multiplexer: { kind: "tmux" } } }),
		).toBeUndefined();
		expect(parseTerminalHostFrame({ ...meta, protocol: 1 })).toBeUndefined();
		expect(parseTerminalHostFrame({ ...meta, theme: { name: "x", colors: { accent: "blue" } } })).toBeUndefined();
		expect(parseTerminalHostFrame({ type: "receipt", ok: true })).toBeUndefined();
	});

	it("sends the settings in host.meta alone and carries nothing the client does not read", () => {
		const request = (fields: object) => ({
			type: "ui.request",
			request: { type: "extension_ui_request", id: "x1", ...fields },
		});
		const refused = [
			{ type: "host.settings", settings },
			{ ...meta, permissionMode: "workspace" },
			{ ...meta, settings: { ...settings, contextMenus: true } },
			{ ...meta, settings: { ...settings, interaction: { ...settings.interaction, rightClickPaste: false } } },
			{ type: "report", id: "btw-1", title: "Side question", markdown: "x", done: true },
			{ type: "host.footer", branch: null, statuses: [], providerCount: 1, state: { usage: footerUsage } },
			{ type: "host.footer", branch: null, statuses: [], state: { cwd: "/w", usage: footerUsage } },
			request({ method: "setStatus", statusKey: "k", statusText: "v" }),
			request({ method: "busy", message: "Working", cancellable: true }),
		];
		for (const frame of refused) expect(parseTerminalHostFrame(frame), JSON.stringify(frame)).toBeUndefined();
		const footer = { type: "host.footer", branch: null, statuses: [], state: { usage: footerUsage } };
		expect(parseTerminalHostFrame(footer)).toBeDefined();
	});

	it("bounds the trust prompt to three to five rows", () => {
		const trust = (rows: number) => ({
			type: "extension_ui_request",
			id: "u1",
			method: "trust",
			title: "Do you trust this folder?",
			subject: "/w",
			body: ["Octocode can read and change files here."],
			detail: "Found here: AGENTS.md",
			rows: Array.from({ length: rows }, () => ({ label: "Not now", note: "exit", value: "not-now" })),
			armDelayMs: 300,
		});
		expect(Value.Check(TerminalUiRequestSchema, trust(2))).toBe(false);
		expect(Value.Check(TerminalUiRequestSchema, trust(3))).toBe(true);
		expect(Value.Check(TerminalUiRequestSchema, trust(6))).toBe(false);
	});

	it("names a response data schema for every frame that gets a response", () => {
		// Extension frames name a panel or a completion request by `id` but are answered by their own frames, never a `response`.
		const unanswered = new Set<string>(TerminalExtensionClientFrameSchemas.map((frame) => frame.properties.type.const));
		const withId = TerminalClientFrameSchema.anyOf
			.filter(
				(member) =>
					"id" in member.properties &&
					member.properties.type.const !== "ui.hold" &&
					!unanswered.has(member.properties.type.const),
			)
			.map((member) => member.properties.type.const);
		expect(Object.keys(TerminalResponseDataSchemas).sort()).toEqual([...withId].sort());
		expect(
			TERMINAL_DIALOG_METHODS.every((method) =>
				TerminalUiRequestSchema.anyOf.some((r) => r.properties.method.const === method),
			),
		).toBe(true);
		expect(Value.Check(TerminalHostFrameSchema, { type: "response", id: "x", ok: true })).toBe(true);
	});
});

describe("get_tree data", () => {
	const node = (id: string, parent: number | null) => ({ entry: { id, type: "message", parentId: null }, parent });

	it("is the flat preorder form: nodes name their parent's index, and the nested form is refused", () => {
		const flat = { nodes: [node("a", null), { ...node("b", 0), label: "L", labelTimestamp: "t" }], leafId: "b" };
		expect(Value.Check(TerminalTreeDataSchema, flat)).toBe(true);
		expect(Value.Check(TerminalTreeDataSchema, { nodes: [], leafId: null })).toBe(true);
		expect(Value.Check(TerminalTreeDataSchema, { tree: [{ entry: { id: "a", type: "message" }, children: [] }] })).toBe(
			false,
		);
		expect(Value.Check(TerminalTreeDataSchema, { nodes: [{ entry: { id: "a" }, parent: null }] })).toBe(false);
		expect(Value.Check(TerminalTreeDataSchema, { nodes: [{ ...node("a", null), parent: -1 }] })).toBe(false);
	});
});
