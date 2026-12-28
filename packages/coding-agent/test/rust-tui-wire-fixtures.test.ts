/**
 * Writes the wire fixtures the Rust client's decoder is tested against (`crates/octocode-tui/fixtures/wire/`, WIRE.md
 * §6): host frames at the top level, client frames under `client/`, sanitizer pairs under `sanitize/`, which activities a
 * terminal draws (`isTerminalActivityRow`) under `activity/`. Frames come
 * from the real code where it exists (an `ApplicationService` over a faux session, `createSessionUI`,
 * `notificationSequence`, `getResolvedThemeColors`, `sanitizeTerminalText`, `visibleControls`) and from samples
 * otherwise; every line is checked against the `terminal-client` schemas. With `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` the
 * files are written (the `TEST_` prefix survives `setup-env.ts`); otherwise a file that differs fails. `client/rust.ndjson` goes the other way: the Rust fixture
 * test writes the frames its types serialize, and this test checks each against the schema.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	APPLICATION_NOTICE_KIND,
	type ApplicationEvent,
	type ApplicationFrame,
	ApplicationFrameSchema,
	isTerminalActivityRow,
	type Question,
	TerminalClientFrameSchema,
	TerminalHostFrameSchema,
	TerminalMultiplexerSchema,
	TerminalResponseDataSchemas,
	type TerminalClientFrame,
	type TerminalHostFrame,
	type TerminalHostSettings,
	type TerminalRequestType,
	type TerminalUiRequest,
	TerminalUiRequestSchema,
} from "@octocodeai/octocode-contracts";
import { sanitizeTerminalText, visibleControls } from "@octocodeai/octocode-common/sanitize";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import { getApplicationPort } from "../src/core/application/index.ts";
import { type ActivityData, entryActivity, nativeActivity } from "../src/core/application/service/activity-data.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { hostSettings, multiplexerFacts } from "../src/modes/rust-tui/meta.ts";
import { createSessionUI, type PendingUiRequests } from "../src/modes/rpc/rpc-mode/ui-context.ts";
import { notificationSequence } from "../src/octocode/ui/notify.ts";
import { getResolvedThemeColors } from "../src/theme/theme.ts";

const WIRE = join(dirname(fileURLToPath(import.meta.url)), "../../../crates/octocode-tui/fixtures/wire");
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";
/** Every time-stamped field reads this instant, so the files do not change between runs. */
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const ndjson = (values: readonly unknown[]) => `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Writes `file` under `UPDATE`, else requires it to equal `content`. */
function fixture(file: string, content: string): void {
	const path = join(WIRE, file);
	if (UPDATE) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
		return;
	}
	expect(existsSync(path), `${file} is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`).toBe(true);
	expect(readFileSync(path, "utf8"), `${file} is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`).toBe(
		content,
	);
}

function expectValid(schema: TSchema, value: unknown, label: string): void {
	const [error] = Value.Errors(schema, value);
	expect(error ? `${error.instancePath} ${error.message}` : undefined, `${label}: ${JSON.stringify(value)}`).toBe(
		undefined,
	);
}

/** The `type`s a union of frame objects admits, nested unions included. */
function frameTypes(schema: TSchema, key = "type"): string[] {
	type Tag = { const?: string; anyOf?: Tag[] };
	const node = schema as { anyOf?: TSchema[]; properties?: Record<string, Tag> };
	if (node.anyOf) return node.anyOf.flatMap((member) => frameTypes(member, key));
	const tag = node.properties?.[key];
	const consts = (value: Tag | undefined): string[] =>
		value?.anyOf ? value.anyOf.flatMap(consts) : value?.const === undefined ? [] : [value.const];
	return consts(tag);
}

/** Random ids (dialog ids, epochs, asset ids) become stable names in order of first appearance. */
function stableIds(values: unknown[], pattern: RegExp, prefix: string): unknown[] {
	const names = new Map<string, string>();
	const text = JSON.stringify(values).replace(pattern, (id) => {
		let name = names.get(id);
		if (!name) {
			name = `${prefix}${names.size + 1}`;
			names.set(id, name);
		}
		return name;
	});
	return JSON.parse(text) as unknown[];
}
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// ---------------------------------------------------------------------------------------------------------------
// Application stream: a real service over a faux session
// ---------------------------------------------------------------------------------------------------------------

function fauxSession() {
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	const session = {
		sessionId: "session-1",
		messages: [],
		isStreaming: false,
		subscribe(fn: typeof listener) {
			listener = fn;
			return () => {
				listener = undefined;
			};
		},
		async prompt() {},
		async abort() {},
		clearQueue: () => ({ steering: [] as string[], followUp: [] as string[] }),
	} as unknown as AgentSession;
	return { session, emit: (event: unknown) => listener?.(event as AgentSessionEvent) };
}

const cursor = (sequence: number) => ({ sessionId: "session-1", epoch: "epoch-1", sequence });
const eventFrame = (sequence: number, event: ApplicationEvent): ApplicationFrame => ({
	protocolVersion: 1,
	cursor: cursor(sequence),
	at: NOW,
	type: "event",
	event,
});

const approval: Question = {
	id: "q1",
	type: "approval",
	question: "Run `npm test`?",
	meta: ["bash · workspace"],
	body: { text: "npm test", label: "Command" },
	notes: [{ text: "Runs the test suite", tone: "muted" }],
	options: [
		{ id: "allow", label: "Allow once", role: "allow_once", recommended: true },
		{ id: "always", label: "Allow for this session", role: "allow_session" },
		{ id: "deny", label: "Deny", role: "deny", tone: "danger" },
	],
	approval: { toolCallId: "tool-2", toolName: "bash", action: "run", targets: ["npm test"] },
};

/** One sample per application event type the faux session does not produce, each schema-checked below. */
const EVENT_SAMPLES: ApplicationEvent[] = [
	{ type: "application.error", id: "m9", code: "content-unavailable", message: "The image is gone" },
	{
		type: "session.model",
		model: {
			provider: "openai",
			id: "gpt-x",
			name: "GPT X",
			input: ["text", "image"],
			thinkingLevel: "high",
			thinkingLevels: ["off", "low", "medium", "high"],
			billing: "plan",
			kind: "subscription",
		},
	},
	{
		type: "session.activity",
		activity: { id: "act-1", kind: "notice", at: NOW, text: "Context compacted", source: "live" },
	},
	{
		type: "session.reset",
		messages: [{ id: "m1", role: "user", text: "hi", complete: true, order: 0, timestamp: NOW }],
		tools: [],
		activities: [{ id: "entry:e1", kind: "compaction", at: NOW, text: "Compacted", source: "session", entryId: "e1" }],
		hasMoreActivities: false,
	},
	{ type: "run.started", runId: "run-1" },
	{ type: "run.settled", runId: "run-1", aborted: false },
	{
		type: "run.settled",
		runId: "run-2",
		aborted: false,
		outcome: { status: "truncated", errorMessage: "The reply was cut off twice", warning: "Held message not saved" },
	},
	{ type: "queue.changed", steering: ["fix the test"], followUp: ["then run lint"] },
	{
		type: "session.status",
		status: "retrying",
		detail: "attempt 2 of 3",
		until: NOW + 4000,
		retry: { kind: "attempt", attempt: 2, max: 3, label: "Retrying (2/3)" },
	},
	{
		type: "session.awaiting",
		awaiting: { kind: "approval", id: "d1", title: "Run bash?", options: ["Allow", "Deny"] },
	},
	{ type: "session.awaiting" },
	{
		type: "session.phase",
		phase: { state: "blocked", title: "Run bash?", words: "Waiting for you: Run bash?" },
		jobStartedAt: NOW,
	},
	{
		type: "session.phase",
		phase: { state: "working", activity: "Reading files", words: "Reading files" },
		jobStartedAt: NOW,
	},
	{
		type: "session.phase",
		phase: {
			state: "waiting",
			agents: 2,
			queued: 0,
			bash: 1,
			external: 0,
			names: { agents: ["scout"], bash: ["npm test"] },
			words: "Waiting on 2 agents (scout) · 1 bash (npm test)",
		},
	},
	{ type: "session.phase", phase: { state: "resuming", label: "after the retry", words: "Resuming: after the retry" } },
	{
		type: "session.phase",
		phase: {
			state: "scheduled",
			timers: 1,
			id: "t1",
			dueAt: NOW + 60000,
			label: "check CI",
			words: "Waiting for check CI · timer t1",
		},
	},
	{ type: "session.phase", phase: { state: "stopped", open: ["B12"], words: "Stopped · B12 still open" } },
	{
		type: "session.phase",
		phase: { state: "failed", error: "The provider refused the key", open: [], words: "The provider refused the key" },
	},
	{ type: "session.phase", phase: { state: "done" } },
	{ type: "session.phase", phase: { state: "idle" } },
	{ type: "command.receipt", receipt: { id: "c1", status: "failed", message: "No run to stop" } },
	{
		type: "session.usage",
		usage: {
			metered: 0.42,
			planEstimate: 1.2,
			unpriced: 0,
			contextPercent: 34.2,
			contextWindow: 271000,
			compactAt: 200000,
		},
	},
	{
		type: "session.quota",
		quota: [
			{
				provider: "openai",
				window: "five_hour",
				label: "5h",
				usedFraction: 0.92,
				resetsAt: NOW + 3600000,
				kind: "plan",
				source: "header",
				observedAt: NOW,
			},
		],
	},
	{
		type: "session.models",
		models: [
			{
				provider: "openai",
				id: "gpt-x",
				name: "GPT X",
				billing: "plan",
				reasoning: true,
				contextWindow: 271000,
				badges: ["default", "new"],
			},
			{ provider: "openai", id: "gpt-old", name: "GPT Old", billing: "plan", badges: ["deprecated"] },
		],
		startupModel: { source: "project", provider: "openai", id: "gpt-x" },
	},
];

async function applicationFrames(): Promise<ApplicationFrame[]> {
	const faux = fauxSession();
	const service = getApplicationPort(faux.session);
	const connection = service.connect({ sessionId: "session-1" });
	const frames: ApplicationFrame[] = [];
	const reading = (async () => {
		for await (const frame of connection) frames.push(frame);
	})();
	await new Promise((resolve) => setTimeout(resolve, 10));
	faux.emit({ type: "message_end", message: { role: "user", content: "Read src/a.ts", timestamp: NOW } });
	faux.emit({ type: "agent_start" });
	faux.emit({ type: "message_start", message: { role: "assistant", content: [], timestamp: NOW } });
	faux.emit({
		type: "message_update",
		message: { role: "assistant", content: [{ type: "text", text: "Reading" }], timestamp: NOW },
		assistantMessageEvent: { type: "text_delta", delta: "Reading", contentIndex: 0 },
	});
	faux.emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "src/a.ts" } });
	faux.emit({
		type: "tool_execution_update",
		toolCallId: "tool-1",
		toolName: "read",
		args: {},
		partialResult: { content: [{ type: "text", text: "export const a = 1;" }] },
	});
	faux.emit({
		type: "tool_execution_end",
		toolCallId: "tool-1",
		toolName: "read",
		result: { content: [{ type: "text", text: "export const a = 1;\n" }] },
		isError: false,
	});
	faux.emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "Reading done: `a` is 1." }],
			timestamp: NOW,
			stopReason: "stop",
		},
	});
	faux.emit({ type: "queue_update", steering: ["and the docs"], followUp: [] });
	faux.emit({ type: "compaction_start", reason: "manual" });
	faux.emit({ type: "compaction_progress", reason: "manual", elapsedMs: 65000, receivedChars: 8000 });
	faux.emit({ type: "agent_end", messages: [] });
	faux.emit({
		type: "agent_settled",
		aborted: false,
		outcome: {
			status: "truncated",
			stopReason: "length",
			errorMessage: "The reply was cut off at the output limit twice",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		},
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	connection.close();
	await reading;
	// A view that attaches now sees the compaction in its snapshot.
	const again = service.connect({ sessionId: "session-1" });
	const reattached = (await again[Symbol.asyncIterator]().next()).value as ApplicationFrame;
	again.close();
	service.dispose();

	// One renaming for both connections, so the snapshot names what the stream named.
	const real = stableIds([...frames, reattached], UUID, "id-") as ApplicationFrame[];
	const snapshot = real.pop();
	const next = real.length;
	const seen = new Set(real.flatMap((frame) => (frame.type === "event" ? [frame.event.type] : [])));
	const samples = EVENT_SAMPLES.filter(
		(event) =>
			!seen.has(event.type) ||
			event.type === "session.phase" ||
			event.type === "session.awaiting" ||
			event.type === "run.settled",
	).map((event, index) => eventFrame(next + index, event));
	const tail: ApplicationFrame[] = [
		// A coalesced delta names the first sequence it stands for.
		{
			...eventFrame(next + samples.length, {
				type: "message.delta",
				messageId: "m-live",
				delta: " more",
				block: { index: 0, length: 4 },
			}),
			fromSequence: next + samples.length - 1,
		} as ApplicationFrame,
		{ protocolVersion: 1, cursor: cursor(next + samples.length), at: NOW, type: "resumed" },
		{ protocolVersion: 1, cursor: cursor(next + samples.length), at: NOW, type: "resync", reason: "overflow" },
		{ protocolVersion: 1, cursor: cursor(next + samples.length), at: NOW, type: "resync", reason: "session-changed" },
	];
	return [...real, ...samples, ...tail, ...(snapshot ? [snapshot] : [])].map((frame) => ({
		...frame,
		cursor: { ...frame.cursor, epoch: "epoch-1" },
	}));
}

// ---------------------------------------------------------------------------------------------------------------
// ui.request: the real RPC session UI, plus the terminal-only methods
// ---------------------------------------------------------------------------------------------------------------

async function uiRequestFrames(): Promise<TerminalHostFrame[]> {
	const out: object[] = [];
	const pending: PendingUiRequests = new Map();
	const asking = createSessionUI((obj) => out.push(obj), pending, { ask: true });
	const plain = createSessionUI((obj) => out.push(obj), pending);
	const dialogs: Promise<unknown>[] = [
		asking.select("Pick a model", ["gpt-x", "claude-y"], { timeout: 30000 }),
		asking.confirm("Overwrite?", "src/a.ts changed on disk", { timeout: 10000 }),
		asking.input("Session name", "fix login"),
		asking.editor("Commit message", "fix: login"),
		asking.editor("Release note", "", { timeout: 20000 }),
		asking.ask?.([approval], { timeout: 60000 }) ?? Promise.resolve(),
		// Without `ask`, an approval reaches the client as a select carrying its card and permission.
		plain.ask?.([approval]) ?? Promise.resolve(),
	];
	asking.notify("Model fell back to gpt-x", "warning");
	asking.notify("Saved");
	asking.setWidget("todo", ["- [ ] docs"], { placement: "belowEditor" });
	asking.setWidget("todo", undefined);
	asking.setTitle("Octocode · fix login");
	asking.setEditorText("/compact keep the API notes");
	// Cancel every dialog, and any a cancelled one opens next, so each promise settles.
	for (let round = 0; pending.size > 0 && round < 10; round++) {
		for (const [id, request] of pending) request.resolve({ type: "extension_ui_response", id, cancelled: true });
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	expect(pending.size).toBe(0);
	await Promise.all(dialogs);
	const dismissable = asking.select("Closed by the host", ["a"], { signal: AbortSignal.abort() });
	const closing = new AbortController();
	const dismissed = asking.confirm("Closed by the host", "the run ended", { signal: closing.signal });
	closing.abort();
	await Promise.all([dismissable, dismissed]);

	const terminalOnly: TerminalUiRequest[] = [
		// A status answer that replaces its owner's last row, with a link after it.
		{
			type: "extension_ui_request",
			id: "n1",
			method: "notify",
			message: "Model: openai/gpt-x",
			notifyType: "info",
			owner: "model",
			link: { url: "https://example.com/models/gpt-x", label: "model card" },
		},
		{ type: "extension_ui_request", id: "w1", method: "setWorkingMessage", message: "Reading the codebase" },
		{ type: "extension_ui_request", id: "w2", method: "setWorkingMessage" },
		{
			type: "extension_ui_request",
			id: "w3",
			method: "setWorkingIndicator",
			frames: ["◐", "◓", "◑", "◒"],
			intervalMs: 120,
		},
		{ type: "extension_ui_request", id: "w4", method: "setWorkingIndicator", frames: [] },
		{ type: "extension_ui_request", id: "w5", method: "setWorkingIndicator" },
		{
			type: "extension_ui_request",
			id: "t1",
			method: "trust",
			title: "Do you trust this folder?",
			subject: "/Users/me/work/app",
			body: [
				"Octocode can read and change files here, run commands, and load this folder's instructions.",
				"Nothing here has been read or run yet.",
			],
			detail: "Found here: AGENTS.md, .mcp.json",
			rows: [
				{ label: "Not now", note: "exit; ask again next time", value: "not-now" },
				{ label: "Trust this folder", note: "(recommended)", value: "folder" },
				{ label: "Trust parent work", note: "everything under ~/work", value: "parent" },
				{ label: "Do not trust", note: "exit; remember this choice", value: "refuse" },
			],
			armDelayMs: 400,
		},
		{
			type: "extension_ui_request",
			id: "t2",
			method: "trust",
			title: "Do you trust this folder?",
			subject: "/Users/me",
			body: ["Octocode can read and change files here."],
			detail: "This folder has no project files yet.",
			footnote: "Folders above this one (your home folder or the filesystem root) cannot be trusted.",
			rows: [
				{ label: "Not now", note: "exit; ask again next time", value: "not-now" },
				{ label: "Trust this folder", note: "(recommended)", value: "folder" },
				{ label: "Do not trust", note: "exit; remember this choice", value: "refuse" },
			],
			armDelayMs: 0,
		},
		{
			type: "extension_ui_request",
			id: "p1",
			method: "pickSession",
			initialScope: "current",
			initialQuery: "login",
			onlySessions: ["session-0"],
			actions: ["Open in a new window", "Copy the resume command"],
		},
		{ type: "extension_ui_request", id: "p2", method: "pickSession", initialScope: "all", actions: [] },
		{
			type: "extension_ui_request",
			id: "th1",
			method: "themeSelect",
			title: "Welcome. Pick a theme:",
			body: ["Moving the cursor previews a theme; nothing is saved until you finish."],
			rows: [
				{ label: "System (matches your terminal colors)", value: "system" },
				{ label: "Dark", value: "dark" },
				{ label: "Light", note: "for bright terminals", value: "light" },
			],
		},
		{
			type: "extension_ui_request",
			id: "t3",
			method: "trust",
			title: "Do you trust this worktree?",
			subject: "/Users/me/work/app-login",
			body: ["Octocode can read and change files here."],
			detail: "A worktree of /Users/me/work/app.",
			rows: [
				{ label: "No", value: "not-now" },
				{ label: "Trust this worktree", value: "folder" },
				{ label: "Do not trust", note: "remember this choice", value: "refuse" },
			],
			armDelayMs: 300,
		},
		{
			type: "extension_ui_request",
			id: "e1",
			method: "set_editor_text",
			text: "fix the login page",
			prepend: true,
		},
		{ type: "extension_ui_request", id: "v1", method: "open_view", view: "model", query: "acme/" },
		{ type: "extension_ui_request", id: "f1", method: "run_foreground", command: "nvim", args: ["-d", "a.ts", "b.ts"] },
		{
			type: "extension_ui_request",
			id: "g1",
			method: "page",
			title: "Permissions",
			notes: ["Rules apply to this workspace."],
			alerts: ["One rule could not be read."],
			facts: [{ label: "Mode", value: "workspace" }],
			sections: [
				{
					heading: "Allowed",
					rows: [
						{
							id: "r1",
							name: "bash: npm test",
							detail: "session",
							badge: "on",
							tone: "success",
							keys: { d: "delete" },
						},
						{ id: "r2", name: "read: **" },
						{ id: "r3", name: "npm run dev", badge: "running", tone: "running" },
					],
				},
				{ heading: "Denied", rows: [], empty: "No denied rules." },
			],
			hints: [
				["enter", "open", 0],
				["esc", "close"],
			],
			nested: true,
			enter: "open",
			legend: ["ready", "attention", "broken", "off"],
			initialId: "r2",
			keys: ["d"],
		},
		{ type: "extension_ui_request", id: "g2", method: "page", title: "Backlog", sections: [], leaveOn: ["/"] },
		{ type: "extension_ui_request", id: "d1", method: "terminal_diagnostics" },
	];
	const real = stableIds(out, UUID, "u").map((obj) => {
		const record = obj as { type: string; id: string };
		const frame: TerminalHostFrame =
			record.type === "extension_ui_dismiss"
				? { type: "ui.dismiss", id: record.id }
				: { type: "ui.request", request: obj as TerminalUiRequest };
		return frame;
	});
	return [...real, ...terminalOnly.map((request): TerminalHostFrame => ({ type: "ui.request", request }))];
}

// ---------------------------------------------------------------------------------------------------------------
// Bridge frames and responses
// ---------------------------------------------------------------------------------------------------------------

const settings: TerminalHostSettings = {
	reducedMotion: false,
	screenReader: false,
	showTerminalProgress: true,
	quietStartup: "header",
	hideThinkingBlock: false,
	showImages: true,
	imageWidthCells: 72,
	outputPad: 1,
	editorPaddingX: 1,
	autocompleteMaxVisible: 7,
	doubleEscapeAction: "fork",
	treeFilterMode: "user-only",
	codeBlockIndent: "    ",
	wheelScrollLines: 3,
	copyOnSelect: false,
	emojiMarks: true,
	toolBands: true,
	surfaceFills: false,
	showHardwareCursor: false,
	externalEditor: "code --wait",
	fullscreenExitOutput: "resume-hint",
	extras: true,
	hover: true,
	frameQueueLimitBytes: 524288,
	interaction: {
		wheelModel: "per-notch",
		scrollbar: "always",
		kitty: true,
		escTimeoutMs: 50,
		pasteTimeoutMs: 1000,
		mouseNotices: {
			on: "Mouse on: scroll and click; alt+m or shift+drag to select text",
			off: "Mouse off: select text with your terminal; alt+m turns it back on",
			selectionHint: "alt+m or shift+drag: select with your terminal",
		},
	},
};

function hostFrames(application: { history: unknown; asset: unknown; payload: unknown; receipt: unknown }) {
	const colors = getResolvedThemeColors("dark");
	const frames: TerminalHostFrame[] = [
		{
			type: "host.meta",
			nextSteps: true,
			protocol: 2,
			version: "1.3.0",
			cwd: "/Users/me/work/app",
			home: "/Users/me",
			sessionId: "session-1",
			sessionName: "fix login",
			sessionFile: "/Users/me/.octocode/sessions/session-1.jsonl",
			theme: {
				name: "system",
				appearance: "dark",
				colors,
				dim: ["dim", "muted"],
				defaults: ["text", "userMessageBg"],
				terminal: { appearance: "dark" },
			},
			settings,
			startup: {
				reason: "startup",
				hasMessages: false,
				backlog: {
					items: { backlog: 4, todo: 2, ongoing: 1, done: 9 },
					epics: { backlog: 1, todo: 0, ongoing: 1, done: 2 },
					closed: 3,
				},
				strip: [
					{ label: "Skills", state: "ready", count: "17", detail: "global 3 · project 14" },
					{ label: "Model", state: "attention", detail: "none selected · /providers" },
				],
			},
			warnings: [
				{
					id: "mcp:browser",
					source: "mcp",
					severity: "error",
					title: "MCP server browser failed",
					detail: ["spawn ENOENT"],
					fix: { command: "/mcp" },
					firstSeen: 1,
					lastSeen: 2,
					count: 2,
				},
			],
			keybindings: { "app.tools.expand": ["ctrl+o"], "app.model.select": [] },
			platform: "darwin",
			terminal: {
				hyperlinks: true,
				images: true,
				imageProtocol: "kitty",
				colorMode: "truecolor",
				kittyPlaceholders: true,
			},
		},
		{
			type: "host.meta",
			protocol: 2,
			version: "1.3.0",
			cwd: "/w",
			theme: { name: "light", colors: getResolvedThemeColors("light") },
			settings: { ...settings, frameQueueLimitBytes: null, quietStartup: false },
			keybindings: {},
			terminal: {
				hyperlinks: false,
				images: true,
				imageProtocol: "sixel",
				multiplexer: { kind: "tmux", passthrough: true, clientTerm: "ghostty" },
				colorMode: "256color",
				kittyPlaceholders: false,
			},
		},
		// A screen reader without hover, in the one frame that carries settings.
		{
			type: "host.meta",
			protocol: 2,
			version: "1.3.0",
			cwd: "/w",
			theme: { name: "dark", colors: getResolvedThemeColors("dark") },
			settings: { ...settings, reducedMotion: true, screenReader: true, hover: false },
			keybindings: {},
			terminal: { hyperlinks: true, images: false, colorMode: "none", kittyPlaceholders: false },
		},
		{
			type: "host.footer",
			branch: "main",
			statuses: [
				{ key: "octocode-plan", text: "plan r2", tone: "accent" },
				{ key: "mcp", text: "2 servers" },
			],
			state: {
				githubToken: true,
				model: "gpt-x",
				kind: "subscription",
				thinking: "high",
				context: { percent: 34.2, window: 271000, compactAt: 200000 },
				usage: { input: 120000, cacheRead: 80000, cacheWrite: 0, output: 9000, cost: 1.24, unpriced: false },
				planBilled: { replies: 3, cost: 2.1 },
				reported: ["agent-1"],
				live: [{ id: "agent-2", parentId: "session-1", cost: 0.3, unpriced: false, billing: "metered" }],
				quota: { label: "5h", usedFraction: 0.92, resetsAt: NOW + 3600000 },
				compactions: 1,
				outputs: { count: 3, last: "report.md" },
				sources: { web: 12, files: 31, mcp: 4 },
				agents: { live: 1, done: 3, stopped: 1, failed: 1, mergeReady: 1 },
				checklist: [
					{ id: "T1", label: "Audit token colours", state: "done", kind: "step" },
					{
						id: "T2",
						label: "Wire checklist frames",
						state: "running",
						kind: "step",
						detail: "before 1/1 · after 0/1",
						startedAt: NOW - 15000,
					},
					{ id: "T3", label: "Run parity tests", state: "pending", kind: "step" },
					{
						id: "agent-2",
						label: "agent-2: Fix Rust TUI glyphs",
						state: "running",
						kind: "subagent",
						detail: "Running bash",
						startedAt: NOW - 42000,
					},
					{
						id: "agent-1",
						label: "agent-1: Audit contracts",
						state: "stopped",
						kind: "subagent",
						detail: "Cancelled by coordinator",
					},
				],
				changes: { added: 1, modified: 2, deleted: 0, plus: 88, minus: 12 },
				chip: {
					icon: "⏵⏵",
					mode: "full",
					counters: "12 actions · 2 ⚠",
					key: "shift+tab",
					short: "⏵⏵ full",
					tone: "warning",
				},
				contextAlarmAt: 66.4,
				cachedPercent: 67,
				sigma: [
					{ text: "Σ", tone: "text" },
					{ text: " ", tone: "text" },
					{ text: "≈$1.54", tone: "text" },
					{ text: " · ", tone: "dim" },
					{ text: "~$2.10 plan", tone: "muted" },
				],
			},
		},
		{
			type: "host.footer",
			branch: null,
			statuses: [],
			state: {
				usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: true },
				context: { percent: null, window: 128000 },
			},
		},
		{
			type: "host.commands",
			commands: [
				{
					name: "compact",
					aliases: [],
					description: "Summarize older turns to free context",
					argumentHint: "[instructions]",
					argumentValues: [],
					source: "builtin",
				},
				{
					name: "settings",
					aliases: ["config", "configuration"],
					description: "Open settings",
					argumentValues: ["show", "set"],
					source: "builtin",
				},
				{
					name: "import",
					aliases: [],
					description: "Import a session",
					argumentKind: "path",
					argumentValues: [],
					source: "builtin",
				},
				{
					name: "review",
					aliases: [],
					description: "Review the diff",
					argumentValues: [],
					source: "prompt",
					sourceTag: "p",
				},
				{
					name: "deploy",
					aliases: [],
					description: "Deploy",
					argumentValues: [],
					source: "extension",
					sourceTag: "t:npm:deploy",
				},
				{
					name: "octocode-research",
					aliases: [],
					description: "Research",
					argumentValues: [],
					source: "skill",
					sourceTag: "u",
					triggers: ["octocode", "research", "investigate"],
				},
			],
		},
		{
			type: "host.queue",
			items: [
				{ id: "q1", mode: "steer", text: "fix the test", imageCount: 0, source: "interactive", carried: false },
				{ id: "held-1", mode: "steer", text: "and the docs", imageCount: 0, source: "interactive", carried: false },
				{
					id: "q2",
					mode: "followUp",
					text: "then run lint",
					imageCount: 1,
					source: "feature",
					held: true,
					carried: false,
				},
				{
					id: "held-2",
					mode: "followUp",
					text: "from the old session",
					imageCount: 0,
					source: "interactive",
					carried: true,
				},
			],
			compacting: true,
		},
		{ type: "host.queue", items: [], compacting: false },
		{
			type: "host.nextSteps",
			sessionId: "session-1",
			submitId: "tui-1",
			runId: "run-1",
			messageId: "m-1",
			steps: [
				{ label: "Review privacy", prompt: "Review log fields for sensitive data.", reason: "CI logs are public." },
				{ label: "Add examples", prompt: "Show a login example.", reason: "The form has new fields." },
				{
					label: "Test keyboard",
					prompt: "Check the form's tab order.",
					reason: "Keyboard users need predictable focus.",
				},
			],
		},
		{ type: "host.tick" },
		{
			type: "host.widgets",
			agents: {
				header: "Agents 1 active",
				totals: "30k tok · ≈$0.96",
				rows: [
					{
						id: "worker-1",
						prefix: "└─ ",
						name: "worker-1",
						role: "implementer",
						state: "running",
						detail: "building widgets",
						startedAt: NOW,
					},
				],
			},
			delivery: {
				items: [{ label: "queued", preview: "check tests" }],
				more: 1,
			},
		},
		{ type: "host.widgets", agents: null, delivery: null },
		// A report that grows in place: the second frame replaces the first block.
		{ type: "report", id: "btw-1", title: "Side question", markdown: "**Question:** why\n\nThe" },
		{
			type: "report",
			id: "btw-1",
			title: "Side question",
			markdown: "**Question:** why\n\nThe cache key changed.",
		},
		...(["osc9", "osc777", "osc99", "bel"] as const).map(
			(method) =>
				({ type: "notify", sequence: notificationSequence(method, "Octocode", "answer ready: done", {}) }) as const,
		),
		{ type: "ui.dismiss", id: "u1" },
		{ type: "panel.open", id: "panel-1", title: "Design", lines: ["\u001b[1mButtons\u001b[0m", "  primary"] },
		{ type: "panel.lines", id: "panel-1", lines: ["\u001b[1mButtons\u001b[0m", "> primary"] },
		{ type: "panel.close", id: "panel-1" },
		{ type: "input.watch", on: true },
		{ type: "editor.watch", change: true, complete: true },
		{ type: "editor.suggestion", text: "!git status" },
		{ type: "editor.suggestion" },
		{
			type: "editor.completions",
			id: "complete-1",
			prefix: "sta",
			items: [
				{ label: "status", insert: "status ", description: "Show the working tree", kind: "subcommand" },
				{ label: "stash", insert: "stash " },
			],
		},
		{ type: "editor.completions", id: "complete-2", prefix: "", items: [] },
	];
	// One response per request type; the id names the type, so the Rust test knows which data shape to read.
	const data: [TerminalRequestType, unknown][] = [
		["submit", { kind: "sent" }],
		["submit", { kind: "queued", mode: "steer" }],
		["submit", { kind: "queued", mode: "followUp" }],
		["submit", { kind: "held" }],
		["submit", { kind: "ran", command: "compact", message: "Compacted 12 turns" }],
		["submit", { kind: "ran", command: "rename" }],
		[
			"submit",
			{
				kind: "ran",
				command: "model",
				message: "Model: openai/gpt-x",
				owner: "model",
				link: { url: "https://example.com/models/gpt-x" },
			},
		],
		["submit", { kind: "report", title: "Context", markdown: "| Part | Tokens |\n|---|---|\n| System | 4k |" }],
		["submit", { kind: "report", title: "Side question", markdown: "**Question:** why", id: "btw-1" }],
		...["model", "thinking", "tree", "fork", "settings", "hotkeys", "queue", "search", "links"].map(
			(view) => ["submit", { kind: "open", view }] as [TerminalRequestType, unknown],
		),
		["submit", { kind: "open", view: "commands", query: "comp" }],
		["submit", { kind: "copy" }],
		["submit", { kind: "mouse" }],
		["submit", { kind: "mouse", capture: false }],
		["submit", { kind: "editor", text: "/model gpt-x" }],
		["submit", { kind: "exit" }],
		["submit", { kind: "refused", message: "A bash command is already running. Press Esc to cancel it first." }],
		["app", application.receipt],
		["app", { id: "tui-2", status: "completed", withdrawn: ["fix the test", "then run lint"] }],
		["rpc", { items: [{ id: "q1", mode: "steer", text: "fix the test" }] }],
		["invoke", null],
		["invoke", { outcome: "sent" }],
		["history", application.history],
		["asset.read", application.payload],
		[
			"sessions.list",
			{
				sessions: [
					{
						path: "/Users/me/.octocode/sessions/session-0.jsonl",
						id: "session-0",
						cwd: "/Users/me/work/app",
						name: "fix login",
						nameSource: "auto",
						parentSessionPath: "/Users/me/.octocode/sessions/session-p.jsonl",
						created: "2026-12-01T10:00:00.000Z",
						modified: "2026-12-01T11:00:00.000Z",
						messageCount: 12,
						firstMessage: "the login page loops",
					},
					{
						path: "/Users/me/.octocode/sessions/session-2.jsonl",
						id: "session-2",
						cwd: "",
						created: "2026-11-30T09:00:00.000Z",
						modified: "2026-11-30T09:30:00.000Z",
						messageCount: 0,
						firstMessage: "",
					},
				],
				extras: {
					"session-0": {
						live: true,
						activity: "working",
						branch: "fix/login",
						checkout: "worktree login",
						cost: "≈$1.84",
						files: 4,
						items: ["B300"],
						agent: "main",
						children: 2,
						matchedTranscript: true,
						worktree: "worktree login",
					},
					"session-2": {},
				},
			},
		],
		["sessions.list", { sessions: [] }],
		["sessions.remove", { removed: ["/Users/me/.octocode/sessions/session-2.jsonl"], problems: [], method: "trash" }],
		["sessions.remove", { removed: [], problems: ['"fix login": it is open in another Octocode process (pid 41)'] }],
		[
			"sessions.rename",
			{
				path: "/Users/me/.octocode/sessions/session-2.jsonl",
				id: "session-2",
				cwd: "/Users/me/work/app",
				name: "release notes",
				created: "2026-11-30T09:00:00.000Z",
				modified: "2026-11-30T09:30:00.000Z",
				messageCount: 4,
				firstMessage: "draft the notes",
			},
		],
		[
			"settings.list",
			{
				settings: [
					{
						key: "autoCompact",
						label: "Auto-compact",
						description: "Compact when the context fills",
						kind: "boolean",
						value: true,
						section: "Context",
					},
					{
						key: "doubleEscapeAction",
						label: "Double Escape",
						description: "What Escape twice does",
						kind: "enum",
						value: "tree",
						values: ["fork", "tree", "none"],
					},
					{
						key: "autocompleteMaxVisible",
						label: "Menu rows",
						description: "Rows in the menu",
						kind: "number",
						value: 5,
						minimum: 1,
						maximum: 50,
						integer: true,
					},
					{
						key: "codeBlockIndent",
						label: "Code indent",
						description: "Indent of code blocks",
						kind: "string",
						value: "  ",
						maxLength: 16,
					},
					{
						key: "retry.fallbackModels",
						label: "Fallback models",
						description: "Models a failed request retries with",
						kind: "json",
						value: '["openai/gpt-5"]',
						section: "retry",
					},
				],
			},
		],
		["settings.set", {}],
		[
			"themes.list",
			{
				current: "dark",
				auto: { lightTheme: "light", darkTheme: "dark" },
				themes: [
					{ name: "dark", appearance: "dark" },
					{ name: "light", appearance: "light" },
					{ name: "mine", path: "/Users/me/.octocode/themes/mine.json" },
				],
			},
		],
		["theme.set", {}],
		["open", {}],
		["open", { run: { command: "nvim", args: ["+12", "/Users/me/work/app/src/a.ts"] } }],
		["permission.cycle", { changed: true }],
	];
	const counts = new Map<string, number>();
	for (const [type, value] of data) {
		expectValid(TerminalResponseDataSchemas[type], value, `${type} response data`);
		const n = (counts.get(type) ?? 0) + 1;
		counts.set(type, n);
		frames.push({ type: "response", id: `${type}#${n}`, ok: true, data: value });
	}
	frames.push({ type: "response", id: "rpc#2", ok: false, error: "prompt is not available here: use submit" });
	frames.push({ type: "response", id: "theme.set#2", ok: false, error: 'Theme "nope" not found' });
	frames.push({ type: "response", id: "settings.set#2", ok: true });
	return frames;
}

/**
 * A failed reply, an auto-retry that sets it aside by a context edit, then a reset: the frames a live client reads
 * (the last line is the snapshot a resumed client reads). The edit's session activity carries the retry for a client that
 * was not watching.
 */
async function retryFrames(cancelled = false): Promise<ApplicationFrame[]> {
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	const user = { role: "user", content: "Read src/a.ts", timestamp: NOW };
	const failed = {
		role: "assistant",
		content: [{ type: "text", text: "Reading" }],
		stopReason: "error",
		errorMessage: "502 bad gateway",
		timestamp: NOW + 500,
	};
	const stamp = (ms: number) => new Date(NOW + ms).toISOString();
	const session = {
		sessionId: "session-1",
		messages: [user, failed] as object[],
		branch: [
			{ id: "e1", type: "message", message: user, timestamp: stamp(0) },
			{ id: "e2", type: "message", message: failed, timestamp: stamp(500) },
		] as object[],
		isStreaming: false,
		sessionManager: { getBranch: () => session.branch },
		subscribe(fn: typeof listener) {
			listener = fn;
			return () => {
				listener = undefined;
			};
		},
		async prompt() {},
		async abort() {},
		clearQueue: () => ({ steering: [] as string[], followUp: [] as string[] }),
	};
	const emit = (event: unknown) => listener?.(event as AgentSessionEvent);
	const service = getApplicationPort(session as unknown as AgentSession);
	const connection = service.connect({ sessionId: "session-1" });
	const frames: ApplicationFrame[] = [];
	const reading = (async () => {
		for await (const frame of connection) frames.push(frame);
	})();
	await new Promise((resolve) => setTimeout(resolve, 10));
	emit({
		type: "auto_retry_start",
		attempt: 1,
		maxAttempts: 3,
		delayMs: 2000,
		errorMessage: "502 bad gateway",
	});
	// `omitRecoveryAttempt`: the failed reply leaves the model context by a context edit.
	session.branch = [
		...session.branch,
		{ id: "e3", type: "context_edit", targetId: "e2", replacement: null, timestamp: stamp(1000) },
		// `retry.ts`: the retry was cancelled before it ran, so the edit's target is not retried.
		...(cancelled
			? [{ id: "e4", type: "custom", customType: "octocode-retry-cancelled", data: "e2", timestamp: stamp(1500) }]
			: []),
	];
	session.messages = [user];
	emit({ type: "session_context_changed" });
	await new Promise((resolve) => setTimeout(resolve, 20));
	connection.close();
	await reading;
	const again = service.connect({ sessionId: "session-1" });
	const resumed = (await again[Symbol.asyncIterator]().next()).value as ApplicationFrame;
	again.close();
	service.dispose();
	return stableIds([...frames, resumed], UUID, "id-") as ApplicationFrame[];
}

/** Live data for the responses that read the application service. */
async function applicationData() {
	const faux = fauxSession();
	const service = getApplicationPort(faux.session);
	faux.emit({ type: "message_end", message: { role: "user", content: "older prompt", timestamp: NOW } });
	const receipt = await service.execute({ id: "tui-1", sessionId: "session-1", action: "prompt", text: "hello" });
	const upload = service.uploadAsset({
		mimeType: "image/png",
		// A 1x1 transparent PNG.
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
		name: "dot.png",
	});
	const payload = service.readAsset(upload.id);
	const history = service.history({ limit: 10 });
	service.dispose();
	const [stable] = stableIds([{ history, asset: upload, payload, receipt }], UUID, "asset-") as [
		{ history: unknown; asset: unknown; payload: unknown; receipt: unknown },
	];
	return stable;
}

// ---------------------------------------------------------------------------------------------------------------
// Client frames
// ---------------------------------------------------------------------------------------------------------------

const CLIENT_FRAMES: TerminalClientFrame[] = [
	{ type: "hello", protocol: 2, client: "octocode-tui" },
	{
		type: "hello",
		protocol: 2,
		client: "octocode-tui",
		terminal: { appearance: "unknown" },
	},
	{
		type: "hello",
		protocol: 2,
		client: "octocode-tui",
		terminal: {
			appearance: "dark",
			colors: {
				foreground: "#d0d0d0",
				background: "#1c1c1c",
				palette: Array.from({ length: 16 }, (_, index) => `#${index.toString(16).repeat(6)}`),
			},
		},
	},
	{ type: "submit", nextSteps: true, id: "tui-1", text: "fix the login page", intent: "send" },
	{ type: "submit", id: "tui-2", text: "then run lint", intent: "followUp" },
	{ type: "submit", id: "tui-3", text: "", intent: "send" },
	{ type: "app", id: "tui-4", command: { id: "tui-4", sessionId: "session-1", action: "abort", runId: "run-1" } },
	{
		type: "app",
		id: "tui-5",
		command: { id: "tui-5", sessionId: "session-1", action: "setModel", provider: "openai", modelId: "gpt-x" },
	},
	{ type: "app", id: "tui-6", command: { id: "tui-6", sessionId: "session-1", action: "setThinking", level: "xhigh" } },
	...(
		[
			{ type: "remove_queued", queueId: "q1" },
			{ type: "move_queued", queueId: "q1", direction: "down" },
			{ type: "clear_queue" },
			{ type: "get_tree" },
			{ type: "get_fork_messages" },
			{ type: "fork", entryId: "e12" },
			{ type: "set_thinking_level", level: "low" },
			{ type: "cycle_thinking_level" },
			{ type: "get_available_thinking_levels" },
			{ type: "abort_retry" },
			{ type: "abort_bash" },
		] as const
	).map((command, index): TerminalClientFrame => ({ type: "rpc", id: `tui-${10 + index}`, command })),
	{ type: "invoke", id: "tui-30", op: "navigateTree", args: ["e12", { summarize: true, label: "before refactor" }] },
	{ type: "invoke", id: "tui-31", op: "abortCompaction", args: [] },
	{ type: "invoke", id: "tui-33", op: "stopActiveWork", args: [] },
	{ type: "invoke", id: "tui-34", op: "holdQueuedInput", args: ["q1"] },
	{ type: "invoke", id: "tui-35", op: "releaseQueuedInput", args: ["q1"] },
	{ type: "invoke", id: "tui-36", op: "setQueuedInputMode", args: ["q1", "followUp"] },
	{ type: "invoke", id: "tui-37", op: "cycleModel", args: [] },
	{ type: "invoke", id: "tui-38", op: "cycleModel", args: ["backward"] },
	{ type: "invoke", id: "tui-39", op: "setEntryLabel", args: ["e12", "before refactor"] },
	{ type: "invoke", id: "tui-59", op: "setEntryLabel", args: ["e12", null] },
	{ type: "ui.response", response: { type: "extension_ui_response", id: "u1", value: "gpt-x" } },
	{ type: "ui.response", response: { type: "extension_ui_response", id: "u2", confirmed: false } },
	{
		type: "ui.response",
		response: {
			type: "extension_ui_response",
			id: "u5",
			replies: [
				{ id: "q1", picks: ["allow"] },
				{ id: "q2", picks: [], text: "use the staging key", auto: true },
				{ id: "q3", cancelled: "declined" },
			],
		},
	},
	{ type: "ui.response", response: { type: "extension_ui_response", id: "u3", cancelled: true } },
	{ type: "ui.response", response: { type: "extension_ui_response", id: "g1", value: "r1", key: "d" } },
	{
		type: "ui.response",
		response: { type: "extension_ui_response", id: "p1", value: "/s/session-0.jsonl", action: "Open in a new window" },
	},
	{ type: "ui.response", response: { type: "extension_ui_response", id: "t1", value: "not-now" } },
	{ type: "ui.hold", id: "u5" },
	{ type: "history", id: "tui-40" },
	{ type: "history", id: "tui-41", before: "m12", activityBefore: "act-3", limit: 50 },
	{ type: "asset.read", id: "tui-44", assetId: "asset-1" },
	{ type: "sessions.list", id: "tui-45" },
	{ type: "sessions.list", id: "tui-46", all: true },
	{ type: "sessions.list", id: "tui-47", picker: "p1", scope: "all" },
	{ type: "sessions.list", id: "tui-65", picker: "p1", scope: "all", query: "login loop" },
	{ type: "sessions.remove", id: "tui-48", picker: "p1", paths: ["/s/session-2.jsonl", "/s/session-3.jsonl"] },
	{ type: "sessions.rename", id: "tui-64", picker: "p1", path: "/s/session-2.jsonl", name: "release notes" },
	{ type: "settings.list", id: "tui-49" },
	{ type: "settings.set", id: "tui-50", key: "autoCompact", value: false },
	{ type: "settings.set", id: "tui-51", key: "doubleEscapeAction", value: "fork" },
	{ type: "settings.set", id: "tui-62", key: "outputPad", value: 0, scope: "project" },
	{ type: "themes.list", id: "tui-52" },
	{ type: "theme.set", id: "tui-53", name: "light", preview: true },
	{ type: "theme.set", id: "tui-54", name: "light" },
	{ type: "theme.set", id: "tui-63", name: "dark", auto: { lightTheme: "light", darkTheme: "dark" } },
	{ type: "open", id: "tui-55", target: "https://example.com/docs" },
	{ type: "open", id: "tui-56", target: "file:///Users/me/work/app/src/a.ts#L12:3" },
	{ type: "permission.cycle", id: "tui-57" },
	{ type: "focus", focused: false },
	{ type: "keypress-activity" },
	{ type: "terminal.appearance", appearance: "light" },
	{ type: "terminal.appearance", appearance: "light", colors: { background: "#fafafa" } },
	{ type: "resync", reason: "delta length mismatch for m4" },
	{ type: "panel.key", id: "panel-1", data: "\u001b" },
	{ type: "panel.key", id: "panel-1", data: "\u001b[A" },
	{ type: "panel.size", id: "panel-1", width: 100, height: 30 },
	{ type: "terminal.size", columns: 100, rows: 30 },
	{ type: "widget.click", key: "octocode-agents", line: 2 },
	{ type: "input.key", data: "\u001b" },
	{ type: "editor.change", text: "!git st", cursor: 7 },
	{ type: "editor.complete", id: "complete-1", text: "!git sta", cursor: 8 },
];

// ---------------------------------------------------------------------------------------------------------------
// Sanitizer pairs (D14): the Rust mirrors must give the same output
// ---------------------------------------------------------------------------------------------------------------

const SANITIZE_INPUTS = [
	"plain text stays",
	"tab\tand\nnewline",
	"crlf\r\nand lone\rreturn",
	"\u001b[31mred\u001b[0m",
	"title \u001b]0;pwned\u0007 after",
	"link \u001b]8;;https://evil.example\u001b\\click\u001b]8;;\u001b\\",
	"unterminated \u001b]0;title\nnext line",
	"dcs \u001bPq#0;2;0;0;0\u001b\\ done",
	"c1 \u009b31m csi and \u009d osc",
	"bidi ‮evil‬ and ⁦isolate⁩",
	"zero​width‌ joiner⁠ word",
	"soft­hyphen and bom﻿",
	"emoji 👩‍💻 keeps its joiner, lone ‍ joiner goes",
	"variation ❤️ ok, stray ️ selector",
	"tags \u{e0041}\u{e0042} hidden",
	"line\u2028separator and\u2029paragraph",
	"bell \u0007 and backspace \b and delete \u007f",
	"kitty \u{10eeee} placeholder",
	"中文 and ＡＢＣ wide",
];

describe("rust tui wire fixtures", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("writes host frames that the terminal-client schemas accept", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: NOW });
		const application = await applicationFrames();
		for (const frame of application) expectValid(ApplicationFrameSchema, frame, "application frame");
		const events = new Set(application.flatMap((frame) => (frame.type === "event" ? [frame.event.type] : [])));
		const eventSchema = (ApplicationFrameSchema.anyOf[1] as { properties: { event: TSchema } }).properties.event;
		expect([...events].sort()).toEqual([...new Set(frameTypes(eventSchema))].sort());
		const phases = new Set(
			application.flatMap((frame) =>
				frame.type === "event" && frame.event.type === "session.phase" ? [frame.event.phase.state] : [],
			),
		);
		expect(phases.size).toBe(9);

		const ui = await uiRequestFrames();
		const methods = new Set(ui.flatMap((frame) => (frame.type === "ui.request" ? [frame.request.method] : [])));
		expect([...methods].sort()).toEqual(frameTypes(TerminalUiRequestSchema, "method").sort());

		const host = hostFrames(await applicationData());
		const all = [...application, ...ui, ...host].map(wire);
		for (const frame of all) expectValid(TerminalHostFrameSchema, frame, "host frame");
		const types = new Set(all.map((frame) => frame.type));
		expect([...types].sort()).toEqual([...new Set(frameTypes(TerminalHostFrameSchema))].sort());

		fixture("application.ndjson", ndjson(application.map(wire)));
		fixture("ui-request.ndjson", ndjson(ui.map(wire)));
		fixture("host.ndjson", ndjson(host.map(wire)));
	});

	it("writes the frames of an auto-retry whose context edit rebuilt the transcript", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: NOW });
		const frames = await retryFrames();
		for (const frame of frames) expectValid(ApplicationFrameSchema, frame, "retry frame");
		const resumed = frames.at(-1);
		expect(resumed).toMatchObject({ type: "snapshot" });
		const snapshot = (resumed as Extract<ApplicationFrame, { type: "snapshot" }>).snapshot;
		expect(snapshot.messages.map((message) => message.errorMessage)).toEqual([undefined, "502 bad gateway"]);
		expect((snapshot.activities ?? []).map((activity) => [activity.kind, activity.source])).toContainEqual([
			"context_edit",
			"session",
		]);
		const live = frames.flatMap((frame) => (frame.type === "event" ? [frame.event] : []));
		const reset = live.find((event) => event.type === "session.reset");
		expect(reset).toBeDefined();
		expect((reset as { messages: { errorMessage?: string }[] }).messages.at(-1)?.errorMessage).toBe("502 bad gateway");
		fixture("retry.ndjson", ndjson(frames.map(wire)));
	});

	it("writes the frames of an auto-retry cancelled before it ran", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: NOW });
		const frames = await retryFrames(true);
		for (const frame of frames) expectValid(ApplicationFrameSchema, frame, "retry frame");
		const resumed = frames.at(-1) as Extract<ApplicationFrame, { type: "snapshot" }>;
		expect(resumed.type).toBe("snapshot");
		const cancel = (resumed.snapshot.activities ?? []).find(
			(activity) => (activity.data as { customType?: string } | undefined)?.customType === "octocode-retry-cancelled",
		);
		expect(cancel).toMatchObject({ source: "session", data: { targetId: "e2" } });
		fixture("retry-cancelled.ndjson", ndjson(frames.map(wire)));
	});

	it("writes a sample of every client frame and accepts every frame the Rust types send", () => {
		for (const frame of CLIENT_FRAMES) expectValid(TerminalClientFrameSchema, frame, "client frame");
		const types = new Set(CLIENT_FRAMES.map((frame) => frame.type));
		expect([...types].sort()).toEqual(frameTypes(TerminalClientFrameSchema).sort());
		fixture("client/frames.ndjson", ndjson(CLIENT_FRAMES));

		const rust = join(WIRE, "client/rust.ndjson");
		expect(
			existsSync(rust),
			"client/rust.ndjson is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 cargo test -p octocode-tui protocol::fixtures",
		).toBe(true);
		const lines = readFileSync(rust, "utf8")
			.split("\n")
			.filter((line) => line.trim());
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) expectValid(TerminalClientFrameSchema, JSON.parse(line), "Rust client frame");
	});

	it("tells the client which multiplexer it runs in and whether a passthrough reaches the terminal outside", () => {
		expect(multiplexerFacts({})).toBeUndefined();
		expect(multiplexerFacts({ STY: "4242.pts-1.host" })).toEqual({ kind: "screen", passthrough: true });
		// `TERM` alone names screen or tmux, but no session to pass anything through.
		expect(multiplexerFacts({ TERM: "screen-256color" })).toEqual({ kind: "screen", passthrough: false });
		expect(multiplexerFacts({ TERM: "tmux-256color" })).toEqual({ kind: "tmux", passthrough: false });
		expect(multiplexerFacts({ ZELLIJ: "0" })).toEqual({ kind: "zellij", passthrough: false });
		for (const env of [{ STY: "1" }, { TERM: "tmux" }, { ZELLIJ: "" }])
			expectValid(TerminalMultiplexerSchema, multiplexerFacts(env), JSON.stringify(env));
	});

	it("shows the startup header under --verbose whatever quietStartup says", () => {
		const settings = SettingsManager.inMemory({ quietStartup: true });
		expect(hostSettings(settings).quietStartup).toBe(true);
		expect(hostSettings(settings, undefined, { verbose: true }).quietStartup).toBe(false);
	});

	it("validates checklist items, non-negative startedAt and agents.stopped on host.footer frames", async () => {
		const validFooter = hostFrames(await applicationData())
			.map(wire)
			.find((frame) => frame.type === "host.footer" && "checklist" in frame.state);
		expect(validFooter).toBeDefined();
		expectValid(TerminalHostFrameSchema, validFooter, "footer with checklist and agents.stopped");

		const negativeStartedAt = {
			type: "host.footer",
			branch: "main",
			statuses: [],
			state: {
				usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
				checklist: [{ id: "T1", label: "Step", state: "running", kind: "step", startedAt: -1 }],
			},
		};
		expect(Value.Check(TerminalHostFrameSchema, negativeStartedAt)).toBe(false);
	});

	it("writes the sanitizer's answers for the Rust mirror", () => {
		const pairs = SANITIZE_INPUTS.map((input) => ({
			input,
			sanitizeTerminalText: sanitizeTerminalText(input),
			visibleControls: visibleControls(input),
		}));
		// The cases are not vacuous: most change under both functions.
		expect(pairs.filter((pair) => pair.sanitizeTerminalText !== pair.input).length).toBeGreaterThan(12);
		expect(pairs.filter((pair) => pair.visibleControls !== pair.input).length).toBeGreaterThan(12);
		fixture("sanitize/terminal-text.ndjson", ndjson(pairs));
	});

	it("writes which activities a terminal transcript draws, for the Rust mirror", () => {
		const entry = (fields: Record<string, unknown>) =>
			entryActivity({ id: "e1", parentId: null, timestamp: new Date(NOW).toISOString(), ...fields } as SessionEntry);
		const custom = (customType: string, data: unknown) => entry({ type: "custom", customType, data });
		const native = (event: Record<string, unknown>) => nativeActivity(event as unknown as AgentSessionEvent);
		// Each sample with whether the chat draws it.
		const samples: Array<[boolean, ActivityData | undefined]> = [
			[false, entry({ type: "model_change", provider: "faux", modelId: "faux-1" })],
			[false, entry({ type: "thinking_level_change", thinkingLevel: "off" })],
			[false, entry({ type: "session_info", name: "named" })],
			[false, entry({ type: "label", targetId: "m1", label: "kept" })],
			[false, custom("octocode-team", { members: 2 })],
			[true, custom("octocode-turn", { ms: 4031, tools: 1 })],
			[
				true,
				custom("octocode-turn", {
					state: "done",
					ms: 4031,
					tools: 1,
					costText: "≈$0.41",
					files: { added: 1, modified: 2, deleted: 0, plus: 88, minus: 12 },
				}),
			],
			[false, custom("octocode-backlog-line", { text: "B-12 done", ref: "B-12", change: "done" })],
			[true, custom("octocode-notice-line", { text: "Lean prompt on", kind: "lean" })],
			[true, custom("octocode-memory-pass", { text: "Memory saved 1 note", pass: "save", trigger: "turn" })],
			[false, custom("octocode-memory-pass", { pass: "save", trigger: "turn" })],
			[true, custom("octocode-compaction-note", { kind: "thrash-stop", reason: "Compaction stopped: no progress" })],
			[false, custom("octocode-compaction-note", { kind: "downshift", reason: "Context reached the threshold" })],
			[false, custom("octocode-wake", { events: [{ kind: "timer", label: "Timer fired" }] })],
			[false, native({ type: "turn_start" })],
			[false, native({ type: "agent_end", messages: [], willRetry: false })],
			[false, native({ type: "thinking_level_changed", level: "high" })],
			[false, native({ type: "compaction_start", reason: "manual" })],
			[true, native({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false, errorMessage: "x" })],
			[false, native({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false })],
			[false, native({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "busy" })],
			[false, native({ type: "auto_retry_end", success: true, attempt: 2 })],
			[true, native({ type: "auto_retry_end", success: false, attempt: 1, cancelledBeforeRetry: true })],
			[true, native({ type: "auto_retry_end", success: false, attempt: 3, finalError: "overloaded" })],
			[true, native({ type: "compaction_end", reason: "threshold", aborted: true, willRetry: false })],
			[true, { kind: "bash_execution_update", text: "shell output\n" }],
			[true, { kind: APPLICATION_NOTICE_KIND, text: "Disk low", data: { level: "warning" } }],
			[false, { kind: "warnings", text: "Warnings changed", data: { revision: 2 } }],
		];
		const pairs = samples.map(([expected, sample]) => {
			if (!sample) throw new Error("every sample projects to an activity");
			const activity = {
				kind: sample.kind,
				...(sample.data !== undefined ? { data: sample.data } : {}),
				...(sample.failed ? { outcome: "failed" as const } : {}),
			};
			const row = isTerminalActivityRow(activity);
			expect(row, JSON.stringify(activity)).toBe(expected);
			return { activity, row };
		});
		fixture("activity/terminal-rows.ndjson", ndjson(pairs));
	});

	it("validates structured host.widgets frames against TerminalHostFrameSchema", () => {
		const frame = {
			type: "host.widgets",
			agents: {
				header: "◈ lead · 1 agent",
				rows: [
					{
						id: "worker-1",
						prefix: "└─ ",
						name: "worker-1",
						role: "implementer",
						state: "running",
						detail: "building widgets",
						startedAt: 1_700_000_000_000,
					},
				],
			},
			delivery: {
				items: [{ label: "queued", preview: "check tests" }],
				more: 1,
			},
		};
		expect(Value.Check(TerminalHostFrameSchema, frame)).toBe(true);
		expect(Value.Check(TerminalHostFrameSchema, { type: "host.widgets", agents: null, delivery: null })).toBe(true);
	});
});
