// The parity corpus of the application projection: session events in, wire frames and host events out, recorded from
// the TypeScript projection. A projection that replaces it (one in the Rust runtime) must replay every scenario's
// `input` and produce the same `frames` and `events`, byte for byte after `normalize`.
//   Record again after an intended wire change: UPDATE_PARITY=1 yarn vitest run test/application-frame-parity.test.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCredentialError } from "@octocodeai/octocode-ai";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { isRustCoreNapiAvailable, loadRustCoreNapi } from "../src/core/rust-core/napi-bridge.ts";
import { PROJECTION_SHADOW_ENV, RustProjectionShadow } from "../src/core/application/service/shadow.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import { ApplicationService } from "../src/core/application/service.ts";
import { encodeApplicationFrame } from "../src/core/application/service/frames.ts";

const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "application-parity", "corpus.json");

const services: ApplicationService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
});

type Block = Record<string, unknown> & { type: string };
type Partial = { role: "assistant"; content: Block[]; stopReason: string; timestamp: number; usage: object };
/** One provider event: how it changes the partial message, and the update the agent delivers for it. */
type Step = { apply: () => void; update: Record<string, unknown> };

const usage = () => ({
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** Builds a provider reply step by step; `play` delivers it as the runtime does, a JSON copy per event. */
class Reply {
	readonly partial: Partial = { role: "assistant", content: [], stopReason: "stop", timestamp: 1000, usage: usage() };
	readonly steps: Step[] = [];

	private block<T extends Block>(index: number): T {
		return this.partial.content[index] as T;
	}

	text(pieces: string[]): this {
		const index = this.partial.content.length;
		this.steps.push({
			apply: () => void this.partial.content.push({ type: "text", text: "" }),
			update: { type: "text_start", contentIndex: index },
		});
		for (const delta of pieces)
			this.steps.push({
				apply: () => void (this.block<{ type: "text"; text: string }>(index).text += delta),
				update: { type: "text_delta", contentIndex: index, delta },
			});
		this.steps.push({ apply: () => {}, update: { type: "text_end", contentIndex: index, content: pieces.join("") } });
		return this;
	}

	thinking(pieces: string[]): this {
		const index = this.partial.content.length;
		this.steps.push({
			apply: () => void this.partial.content.push({ type: "thinking", thinking: "" }),
			update: { type: "thinking_start", contentIndex: index },
		});
		for (const delta of pieces)
			this.steps.push({
				apply: () => void (this.block<{ type: "thinking"; thinking: string }>(index).thinking += delta),
				update: { type: "thinking_delta", contentIndex: index, delta },
			});
		this.steps.push({
			apply: () => {},
			update: { type: "thinking_end", contentIndex: index, content: pieces.join("") },
		});
		return this;
	}

	toolCall(id: string, name: string, args: Record<string, unknown>): this {
		const index = this.partial.content.length;
		const json = JSON.stringify(args);
		const pieces = json.match(/.{1,8}/gs) ?? [];
		this.steps.push({
			apply: () => void this.partial.content.push({ type: "toolCall", id, name, arguments: {}, partialJson: "" }),
			update: { type: "toolcall_start", contentIndex: index },
		});
		let sent = "";
		for (const delta of pieces)
			this.steps.push({
				apply: () => {
					sent += delta;
					const block = this.block<Block>(index);
					block.partialJson = sent;
					try {
						block.arguments = JSON.parse(sent);
					} catch {
						// Not yet whole: the provider keeps the last arguments it could parse.
					}
				},
				update: { type: "toolcall_delta", contentIndex: index, delta },
			});
		this.steps.push({
			apply: () => {
				const block = this.block<Block>(index);
				delete block.partialJson;
				block.arguments = args;
			},
			update: { type: "toolcall_end", contentIndex: index, toolCall: { type: "toolCall", id, name, arguments: args } },
		});
		this.partial.stopReason = "toolUse";
		return this;
	}

	/** The session events of the reply, the provider `lead` steps ahead of each delivered update. */
	events(lead: number): unknown[] {
		const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
		const out: unknown[] = [];
		const stopReason = this.partial.stopReason;
		this.partial.stopReason = "stop";
		out.push({ type: "message_start", message: copy(this.partial) });
		const send = (step: Step) => {
			const message = copy(this.partial);
			out.push({ type: "message_update", message, assistantMessageEvent: { ...step.update, partial: message } });
		};
		this.steps.forEach((step, index) => {
			step.apply();
			if (index >= lead) send(this.steps[index - lead]);
		});
		for (const step of this.steps.slice(Math.max(0, this.steps.length - lead))) send(step);
		this.partial.stopReason = stopReason;
		out.push({ type: "message_end", message: copy(this.partial) });
		return out;
	}
}

const words = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i} `);
/** A credential split across deltas: the wire holds it until it can prove the text free of it, then redacts it. */
const TOKEN = `ghp_${"aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z5A".slice(0, 36)}`;

/**
 * `resumeAt`: after this many inputs a second view connects with the cursor of the last frame the first got.
 * `joinAt`: after this many inputs a third view connects with no cursor, so it starts from a snapshot.
 */
type Scenario = { history?: unknown[]; input: unknown[]; resumeAt?: number; joinAt?: number };

const toolResult = (id: string, text: string, isError = false) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text }],
	isError,
	timestamp: 2000,
});
/** A one-pixel PNG. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const scenarios: Record<string, () => Scenario> = {
	"text stream": () => ({ input: new Reply().text(words(40, "t")).events(0) }),
	"thinking then text, provider two events ahead": () => ({
		input: new Reply().thinking(words(30, "k")).text(words(30, "t")).events(2),
	}),
	"tool call stream": () => ({
		input: new Reply()
			.text(words(5, "t"))
			.toolCall("call-1", "read", { path: "src/index.ts", offset: 10, limit: 200 })
			.events(0),
	}),
	"text past the preview bound": () => ({
		input: new Reply().text(Array.from({ length: 45 }, (_, i) => `${i} `.padEnd(400, "long words "))).events(0),
	}),
	"credential split across deltas": () => ({
		input: new Reply().text(["key: ", TOKEN.slice(0, 7), TOKEN.slice(7, 20), TOKEN.slice(20), " done"]).events(0),
	}),
	"a run with a tool call, its progress and result": () => {
		const args = { path: "src/index.ts" };
		const reply = new Reply().text(words(3, "t")).toolCall("call-1", "read", args);
		const result = toolResult("call-1", "export {};\n".repeat(20));
		return {
			input: [
				{ type: "agent_start" },
				{ type: "turn_start" },
				...reply.events(0),
				{ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args },
				{
					type: "tool_execution_update",
					toolCallId: "call-1",
					toolName: "read",
					args,
					partialResult: { content: [{ type: "text", text: "reading" }] },
				},
				{
					type: "tool_execution_end",
					toolCallId: "call-1",
					toolName: "read",
					result: { content: result.content, details: {} },
					isError: false,
					durationMs: 12,
				},
				{ type: "message_start", message: result },
				{ type: "message_end", message: result },
				{ type: "queue_update", steering: ["also check tests"], followUp: [] },
				{ type: "agent_settled", aborted: false },
			],
		};
	},
	"a view joins while a tool runs": () => {
		const args = { path: "src/index.ts" };
		const reply = new Reply().text(words(3, "t")).toolCall("call-1", "read", args);
		const result = toolResult("call-1", "export {};\n");
		return {
			input: [
				{ type: "agent_start" },
				{ type: "turn_start" },
				...reply.events(0),
				{ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args },
				{
					type: "tool_execution_update",
					toolCallId: "call-1",
					toolName: "read",
					args,
					partialResult: { content: [{ type: "text", text: "reading" }] },
				},
				{ type: "queue_update", steering: ["also check tests"], followUp: ["then lint"] },
				{
					type: "tool_execution_end",
					toolCallId: "call-1",
					toolName: "read",
					result: { content: result.content, details: {} },
					isError: false,
					durationMs: 12,
				},
				{ type: "agent_settled", aborted: false },
			],
			joinAt: 17,
		};
	},
	"tools with their own display": () => ({
		input: [
			{ type: "agent_start" },
			{ type: "tool_execution_start", toolCallId: "c1", toolName: "custom_view", args: { path: "a.ts" } },
			{
				type: "tool_execution_end",
				toolCallId: "c1",
				toolName: "custom_view",
				result: { content: [{ type: "text", text: "one\ntwo\nthree" }], details: {} },
				isError: false,
			},
			{ type: "tool_execution_start", toolCallId: "c2", toolName: "broken_view", args: { path: "b.ts" } },
			{
				type: "tool_execution_end",
				toolCallId: "c2",
				toolName: "broken_view",
				result: { content: [{ type: "text", text: "old shape" }] },
				isError: false,
			},
			{ type: "agent_settled", aborted: false },
		],
		joinAt: 6,
	}),
	"a failed tool and a stopped response": () => {
		const args = { command: "false" };
		const reply = new Reply().toolCall("call-2", "bash", args);
		reply.partial.stopReason = "error";
		return {
			input: [
				{ type: "agent_start" },
				...reply.events(0),
				{
					type: "tool_execution_end",
					toolCallId: "call-2",
					toolName: "bash",
					result: { content: [{ type: "text", text: "exit 1" }], details: {} },
					isError: true,
				},
				{ type: "agent_settled", aborted: true, outcome: { status: "error", errorMessage: "boom" } },
			],
		};
	},
	"session entries as activities": () => {
		const at = (n: number) => `2026-12-05T10:00:0${n}.250Z`;
		const entry = (id: string, rest: Record<string, unknown>, n = 1) => ({
			type: "entry_appended",
			entry: { id, parentId: null, timestamp: at(n), ...rest },
		});
		return {
			input: [
				entry("e1", {
					type: "usage",
					kind: "cache_warm",
					provider: "p",
					model: "m",
					note: "warmed",
					usage: {
						input: 1,
						output: 2,
						cacheRead: 3,
						cacheWrite: 4,
						totalTokens: 10,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
					},
				}),
				entry("e2", { type: "thinking_level_change", thinkingLevel: "high" }, 2),
				entry("e3", { type: "model_change", provider: "p", modelId: "m2" }, 3),
				entry("e4", { type: "session_info", name: "demo" }, 4),
				entry("e5", { type: "label", targetId: "e1", label: "" }, 5),
				entry("e6", { type: "context_edit", targetId: "e1", replacement: null }, 6),
				entry(
					"e7",
					{
						type: "compaction",
						summary: "short",
						firstKeptEntryId: "e1",
						tokensBefore: 99,
						details: { estimatedTokensAfter: 7, lifted: [1, 2] },
					},
					7,
				),
				entry("e8", { type: "branch_summary", fromId: "e1", summary: "branch" }, 8),
				entry("e9", { type: "custom", customType: "octocode-turn", data: { ms: 134000, tools: 3, cost: 0.12 } }, 9),
				entry("e10", {
					type: "custom",
					customType: "octocode-wake",
					data: { events: [{ kind: "backlog", label: "B1  done\u202e", from: "other\u200b" }, { bad: true }] },
				}),
				entry("e11", {
					type: "custom",
					customType: "octocode-compaction-note",
					data: { kind: "thrash-stop", reason: "Stopped compacting" },
				}),
				entry("e12", {
					type: "custom",
					customType: "octocode-memory-pass",
					data: { text: "memory failed", pass: 2, trigger: "idle", error: "x" },
				}),
				entry("e13", { type: "custom", customType: "octocode-retry-cancelled", data: "target-1" }),
				entry("e14", { type: "custom", customType: "octocode-fallback", data: {} }),
				entry("e15", { type: "custom", customType: "someone-elses", data: { secret: 1 } }),
				entry("e16", { type: "message", message: { role: "user", content: "x" } }),
			],
		};
	},
	"status: compaction, retry and a quiet model": () => ({
		input: [
			{ type: "agent_start" },
			{ type: "compaction_start", reason: "threshold" },
			{ type: "compaction_progress", reason: "threshold", elapsedMs: 1500, receivedChars: 420 },
			{ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false },
			{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 60_000, errorMessage: "overloaded" },
			{ type: "model_wait", idleMs: 25_000 },
			{ type: "auto_retry_end", success: false, attempt: 3, finalError: "overloaded" },
			{ type: "thinking_level_changed", level: "high" },
			{ type: "session_info_changed", name: "demo" },
			{ type: "agent_end", messages: [], willRetry: false },
		],
		joinAt: 3,
	}),
	"a user shell command and a compaction summary": () => {
		const shell = {
			role: "bashExecution",
			command: "echo hi",
			output: "hi\n",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 7,
		};
		const compaction = {
			role: "compactionSummary",
			summary:
				"The user asked for tests.\n\n## User Messages (verbatim, oldest first)\n<user-message>\nadd tests\n</user-message>",
			tokensBefore: 12345,
			timestamp: 8,
		};
		return {
			input: [
				{ type: "bash_execution_update", delta: "hi\n" },
				{ type: "message_start", message: shell },
				{ type: "message_end", message: shell },
				{ type: "message_start", message: compaction },
				{ type: "message_end", message: compaction },
				{
					type: "compaction_end",
					reason: "manual",
					aborted: false,
					willRetry: false,
					result: { summary: compaction.summary, firstKeptEntryId: "e1", tokensBefore: 12345 },
				},
			],
		};
	},
	"a user image and a custom message": () => {
		const user = {
			role: "user",
			content: [
				{ type: "text", text: "what is this?" },
				{ type: "image", data: PIXEL, mimeType: "image/png" },
			],
			timestamp: 5,
		};
		const custom = {
			role: "custom",
			customType: "recall-notice",
			content: "Recalled 2 notes",
			display: true,
			timestamp: 6,
		};
		return {
			input: [
				{ type: "message_start", message: user },
				{ type: "message_end", message: user },
				{ type: "message_start", message: custom },
				{ type: "message_end", message: custom },
			],
		};
	},
	"a view resumes from its cursor mid-stream": () => ({
		input: new Reply().text(words(20, "t")).events(0),
		resumeAt: 10,
	}),
	"hydrated history, then a turn": () => ({
		history: [
			{ role: "user", content: "first", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				stopReason: "stop",
				timestamp: 2,
				usage: usage(),
			},
		],
		input: [
			{ type: "message_start", message: { role: "user", content: "second", timestamp: 3 } },
			{ type: "message_end", message: { role: "user", content: "second", timestamp: 3 } },
			...new Reply().text(words(10, "r")).events(1),
		],
	}),
};

/** Stable across runs: frame times, the cursor epoch, run ids and temp paths vary. */
function normalize(lines: string[]): string[] {
	const epochs = new Map<string, string>();
	return lines.map((line) =>
		line
			.replace(/"(at|startedAt|until)":\d+/g, '"$1":0')
			.replace(/"epoch":"([^"]+)"/g, (_, epoch: string) => {
				if (!epochs.has(epoch)) epochs.set(epoch, `epoch-${epochs.size}`);
				return `"epoch":"${epochs.get(epoch)}"`;
			})
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>"),
	);
}

/** Tools with their own `display()`; the Rust projection's test double (`corpus_tests.rs`) draws the same. */
const TOOL_RENDERERS: Record<string, { display: (input: never) => unknown }> = {
	custom_view: {
		display: ({
			toolName,
			args,
			result,
			status,
		}: {
			toolName: string;
			args: { path?: string };
			result?: { content: { text: string }[] };
			status: string;
		}) => ({
			title: `Custom ${toolName}`,
			summary: String(args.path),
			blocks: result ? [{ type: "text", text: `lines: ${result.content[0].text.split("\n").length}` }] : [],
			...(status === "completed" ? { outcome: { text: "done" } } : {}),
		}),
	},
	broken_view: {
		display: () => {
			throw new Error("cannot read this result\nsecond line");
		},
	},
};

/** Events the host publishes that no session event implies: the facts of a snapshot. */
const HOST_FACTS = [
	{ type: "session.model", model: { provider: "faux", id: "m-1", name: "Model one" } },
	{ type: "session.usage", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: 0.5 } },
	{ type: "session.quota", quota: { limits: [{ id: "daily", used: 1, limit: 10 }] } },
	{ type: "session.models", models: [{ provider: "faux", id: "m-1", name: "Model one" }], startupModel: { id: "m-1" } },
	{ type: "session.awaiting", awaiting: { id: "ask-1", kind: "question", title: "Pick" } },
	{ type: "session.phase", phase: { name: "working", detail: "x" }, jobStartedAt: 5 },
];

/** Plays a scenario through `ApplicationService` with one connected view and one host listener. */
async function play(
	scenario: Scenario,
	beforeDispose?: (service: ApplicationService) => void,
): Promise<{ frames: string[]; events: string[]; resumed?: string[]; joined?: string[] }> {
	let receive: ((event: AgentSessionEvent) => void) | undefined;
	const session = {
		sessionId: "parity",
		messages: [...(scenario.history ?? [])],
		isStreaming: false,
		subscribe(listener: typeof receive) {
			receive = listener;
			return () => void (receive = undefined);
		},
		featureHost: { getMessageRenderer: () => undefined },
		getToolRenderers: (name: string) => TOOL_RENDERERS[name],
	};
	const service = new ApplicationService(session as unknown as AgentSession);
	services.push(service);
	const events: string[] = [];
	service.subscribe((event) => events.push(JSON.stringify(event)));
	const frames: string[] = [];
	const connection = service.connect({ sessionId: "parity", origin: "terminal" } as never);
	const reading = (async () => {
		for await (const frame of connection) frames.push(encodeApplicationFrame(frame));
	})();
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	await settle();
	const resumed: string[] = [];
	let resuming: Promise<void> | undefined;
	const joined: string[] = [];
	let joining: Promise<void> | undefined;
	// Each event is its own copy, as the runtime's are, except that a message's `message_end` carries the object its
	// `message_start` did (the runtime announces one object per message, `runtime-agent/event-port.ts`).
	const open = new Map<string, Record<string, unknown>>();
	const delivered = (event: unknown): AgentSessionEvent => {
		const copy = structuredClone(event) as { type: string; message?: Record<string, unknown> };
		const message = copy.message;
		if (message && message.role !== "assistant") {
			const key = JSON.stringify([message.role, message.timestamp, message.toolCallId]);
			if (copy.type === "message_start") open.set(key, message);
			else if (copy.type === "message_end" && open.has(key)) {
				copy.message = Object.assign(open.get(key)!, message);
				open.delete(key);
			}
		}
		return copy as AgentSessionEvent;
	};
	for (const [index, event] of scenario.input.entries()) {
		if (index === scenario.resumeAt) {
			const { cursor } = JSON.parse(frames.at(-1)!) as { cursor: unknown };
			const again = service.connect({ sessionId: "parity", origin: "terminal", cursor } as never);
			resuming = (async () => {
				for await (const frame of again) resumed.push(encodeApplicationFrame(frame));
			})();
			await settle();
		}
		if (index === scenario.joinAt) {
			const late = service.connect({ sessionId: "parity", origin: "terminal" } as never);
			joining = (async () => {
				for await (const frame of late) joined.push(encodeApplicationFrame(frame));
			})();
			await settle();
		}
		receive?.(delivered(event));
		await settle();
	}
	beforeDispose?.(service);
	service.dispose();
	await reading.catch(() => undefined);
	await resuming?.catch(() => undefined);
	await joining?.catch(() => undefined);
	const all = normalize([...frames, "--", ...resumed, "--", ...joined]);
	const first = all.indexOf("--");
	const second = all.indexOf("--", first + 1);
	return {
		frames: all.slice(0, first),
		events: normalize(events),
		...(scenario.resumeAt === undefined ? {} : { resumed: all.slice(first + 1, second) }),
		...(scenario.joinAt === undefined ? {} : { joined: all.slice(second + 1) }),
	};
}

describe("application projection parity corpus", () => {
	it("replays every scenario to the recorded frames and host events", async () => {
		const recorded: Record<
			string,
			Scenario & { frames: string[]; events: string[]; resumed?: string[]; joined?: string[] }
		> = {};
		for (const [name, make] of Object.entries(scenarios)) {
			const scenario = make();
			recorded[name] = { ...scenario, ...(await play(scenario)) };
		}
		// Two plays of one scenario agree: the corpus records nothing that varies from run to run.
		expect((await play(scenarios["text stream"]())).frames).toEqual(recorded["text stream"].frames);
		if (process.env.UPDATE_PARITY || !existsSync(CORPUS)) {
			mkdirSync(dirname(CORPUS), { recursive: true });
			writeFileSync(CORPUS, `${JSON.stringify(recorded, null, 1)}\n`);
		}
		const corpus = JSON.parse(readFileSync(CORPUS, "utf8")) as typeof recorded;
		expect(Object.keys(corpus)).toEqual(Object.keys(recorded));
		for (const name of Object.keys(recorded)) {
			expect(recorded[name].frames, name).toEqual(corpus[name].frames);
			expect(recorded[name].events, name).toEqual(corpus[name].events);
			expect(recorded[name].input, name).toEqual(corpus[name].input);
			expect(recorded[name].resumed, name).toEqual(corpus[name].resumed);
			expect(recorded[name].joined, name).toEqual(corpus[name].joined);
		}
		// Every scenario streams: views get deltas, not only whole messages.
		const streaming = Object.keys(scenarios).filter(
			(name) => !/^(hydrated|a user image|status:|a user shell|tools with|session entries)/.test(name),
		);
		for (const name of streaming)
			expect(
				recorded[name].frames.some((frame) => frame.includes('"message.delta"')),
				name,
			).toBe(true);
		// The resumed view gets the frames it missed after a `resumed` marker, not a snapshot.
		const resumed = corpus["a view resumes from its cursor mid-stream"].resumed ?? [];
		expect(resumed[0]).toContain('"type":"resumed"');
		expect(resumed.slice(1)).toEqual(
			corpus["a view resumes from its cursor mid-stream"].frames.slice(-resumed.length + 1),
		);
		// Views never see the credential, though the session events carry it.
		const credential = corpus["credential split across deltas"];
		expect(JSON.stringify(credential.input)).toContain(TOKEN);
		expect(credential.frames.join("\n")).not.toContain(TOKEN);
	}, 60_000);
});

/** Failure texts sessions recorded before error kinds existed: which of them read as a refused credential. */
const CREDENTIAL_TEXTS = [
	"401 Unauthorized",
	"HTTP 401: invalid x-api-key",
	"Incorrect API key provided: sk-abc",
	"invalid_api_key",
	"ExpiredTokenException: The security token included in the request is expired",
	"The security token included in the request is invalid",
	"Request had invalid authentication credentials",
	"API key not valid. Please pass a valid API key.",
	"API_KEY_INVALID",
	"OAuth token has expired",
	"refresh token has been revoked",
	"invalid_grant: refresh token revoked",
	"Missing API key",
	"The api key is missing",
	"The SSO session associated with this profile has expired or is otherwise invalid. To refresh this SSO session run aws sso login",
	'{"message":"Bad credentials"}',
	"Request had insufficient authentication scopes",
	"Authentication Fails, Your api key: ****abcd is invalid",
	"Not logged in \u00b7 Please run /login",
	"your refresh token was already used",
	"You didn't provide an API key",
	"x-api-key header is required",
	"No auth credentials found",
	"Could not load credentials from any providers",
	"Unable to locate credentials",
	"Please log out and sign in again",
	"Your session has expired. Please reauthenticate.",
	"unauthorized",
	"403 Forbidden: invalid token",
	"403 Forbidden",
	"permission denied for this region",
	"Error 4010 occurred",
	"request id 14012",
	"Rate limit exceeded, retry in 20s",
	"overloaded_error",
	"missing token count in usage",
	"The model `gpt-9` does not exist",
	"model_not_found",
	"You do not have access to the model claude-x",
	"Access to this model is denied; invalid api key",
	"401 on model gpt-9 is not available for your account",
	"context length exceeded",
	"",
];

describe("credential error text", () => {
	it("reads a refused credential as the TypeScript does", () => {
		const path = join(dirname(CORPUS), "credential-errors.json");
		const recorded = CREDENTIAL_TEXTS.map((text) => ({ text, credential: isCredentialError(text) }));
		if (process.env.UPDATE_PARITY || !existsSync(path)) writeFileSync(path, `${JSON.stringify(recorded, null, 1)}\n`);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(recorded);
		expect(recorded.some((row) => row.credential)).toBe(true);
		expect(recorded.some((row) => !row.credential)).toBe(true);
	});
});

const SANITIZE_TEXTS = [
	"plain",
	"a\u001b]0;title\u0007b",
	"\u001b[31mred\u001b[0m x",
	"a\r\nb\rc\u2028d",
	"a\u200bb\u202ec",
	"\u{1F469}\u200d\u{1F4BB} ok \u200d x",
	"1\ufe0f ok a\ufe0f",
	"\u0001\u007f\u009fz",
	"\u001bP data\u001b\\ after",
	"\u009dxx\nnext",
	"tags \u{e0041}\u{e0042} gone",
	"\u00adsoft\u2060join",
	"\u{1F44D}\u{1F3FD}\ufe0f thumbs",
	"\u001b[?25l hide cursor",
	"tab\there\u000bvt",
];

describe("terminal text sanitizing", () => {
	it("cleans text as the TypeScript does", () => {
		const path = join(dirname(CORPUS), "sanitize-text.json");
		const recorded = SANITIZE_TEXTS.map((text) => ({ text, shown: sanitizeTerminalText(text) }));
		if (process.env.UPDATE_PARITY || !existsSync(path)) writeFileSync(path, `${JSON.stringify(recorded, null, 1)}\n`);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(recorded);
		expect(recorded.some((row) => row.text !== row.shown)).toBe(true);
	});
});

describe("shadow mode", () => {
	it("stops and reports once at the first difference or event the port cannot show", () => {
		const reports: string[] = [];
		const event = { type: "agent_start" };
		const fake = (events: string[], fail = false) =>
			({
				hydrate: () => {},
				receive: () => {
					if (fail) throw new Error("unported: something");
					return { frames: [], events };
				},
				connect: () => [],
				snapshot: () => "{}",
			}) as never;
		const published = [{ type: "run.started", runId: "11111111-1111-4111-8111-111111111111" }] as never[];
		const same = RustProjectionShadow.with(
			fake(['{"type":"run.started","runId":"22222222-2222-4222-8222-222222222222"}']),
			() => undefined,
			(e) => reports.push(e.message),
		);
		same.compare(event, published);
		expect(reports).toEqual([]);
		const differs = RustProjectionShadow.with(
			fake(['{"type":"run.settled"}']),
			() => undefined,
			(e) => reports.push(e.message),
		);
		differs.compare(event, published);
		differs.compare(event, published);
		expect(reports).toHaveLength(1);
		expect(reports[0]).toContain("Rust projection differs");
		const unported = RustProjectionShadow.with(
			fake([], true),
			() => undefined,
			(e) => reports.push(e.message),
		);
		unported.compare(event, published);
		expect(reports[1]).toContain("unported");
	});

	it.skipIf(!isRustCoreNapiAvailable() || !loadRustCoreNapi()?.ApplicationProjection)(
		"the addon's projection agrees with the TypeScript one on every corpus scenario",
		async () => {
			vi.stubEnv(PROJECTION_SHADOW_ENV, "1");
			const warnings: string[] = [];
			const listener = (warning: Error) => warnings.push(warning.message);
			process.on("warning", listener);
			try {
				for (const name of Object.keys(JSON.parse(readFileSync(CORPUS, "utf8")))) await play(scenarios[name]());
				await new Promise((resolve) => setImmediate(resolve));
			} finally {
				process.off("warning", listener);
				vi.unstubAllEnvs();
			}
			expect(warnings.filter((text) => text.includes("shadow stopped"))).toEqual([]);
		},
	);

	it.skipIf(!isRustCoreNapiAvailable() || !loadRustCoreNapi()?.ApplicationProjection?.prototype.history)(
		"the addon's history pages and assets equal the TypeScript service's on every corpus scenario",
		async () => {
			const addon = loadRustCoreNapi()!;
			const display = (name: string, input: string) => {
				const render = TOOL_RENDERERS[name]?.display;
				if (!render) return null;
				try {
					return JSON.stringify(render(JSON.parse(input) as never));
				} catch (error) {
					return JSON.stringify({ error: String(error) });
				}
			};
			const compared: string[] = [];
			for (const name of Object.keys(JSON.parse(readFileSync(CORPUS, "utf8")))) {
				const scenario = scenarios[name]();
				await play(scenario, (service) => {
					const rust = new addon.ApplicationProjection("parity", "epoch", false);
					rust.listen(false);
					rust.hydrate(JSON.stringify(scenario.history ?? []), display);
					for (const event of scenario.input) rust.receive(JSON.stringify(event), display);
					// Page back through both histories by their own cursors, with several page sizes.
					for (const limit of [1, 2, 7, 100, undefined]) {
						// Ids that carry a random part differ between the two runs, so each side follows its own cursors.
						const ours: { before?: string; activityBefore?: string } = {};
						const theirs: { before?: string; activityBefore?: string } = {};
						let last = false;
						for (let pages = 0; pages < 200 && !last; pages++) {
							const ts = service.history({ ...ours, limit });
							const got = JSON.parse(rust.history(theirs.before, theirs.activityBefore, limit)) as typeof ts;
							expect(normalize([JSON.stringify(got)]), `${name} limit ${limit} page ${pages}`).toEqual(
								normalize([JSON.stringify(ts)]),
							);
							ours.before = ts.before;
							ours.activityBefore = ts.activityBefore;
							theirs.before = got.before;
							theirs.activityBefore = got.activityBefore;
							last = !ts.hasMore && !ts.hasMoreActivities;
							compared.push(name);
						}
					}
					// A message the caller names is shown under that id; one it never named is minted once and stays stable.
					for (const event of scenario.input) {
						if ((event as { type?: string }).type !== "message_end") continue;
						const message = (event as { message: unknown }).message;
						const ours = service.normalizeMessage(message);
						// The caller names the message it knows: Rust shows it under TypeScript's id, like with like.
						const theirs = JSON.parse(rust.normalize(JSON.stringify(message), ours.id)) as typeof ours;
						expect(normalize([JSON.stringify(theirs)]), `${name} normalize`).toEqual(normalize([JSON.stringify(ours)]));
						expect(theirs.id).toBe(ours.id);
						const minted = JSON.parse(rust.normalize(JSON.stringify(message))) as typeof ours;
						expect(JSON.parse(rust.normalize(JSON.stringify(message))).id, `${name} minted id is stable`).toBe(
							minted.id,
						);
					}
					// Facts only the host knows: published to both, they show in both snapshots alike.
					for (const event of HOST_FACTS) {
						service.publishDomain(event as never);
						rust.publish(JSON.stringify(event));
					}
					// The snapshot a view starts from: the same read model, whichever projection built it.
					expect(normalize([rust.snapshot()]), `${name} snapshot`).toEqual(
						normalize([JSON.stringify(service.getSnapshot())]),
					);
					expect(() => rust.history("nope")).toThrow("History cursor is not in this session");
					expect(() => rust.history(undefined, "nope")).toThrow("Activity cursor is not in this session");
					expect(() => service.history({ before: "nope" })).toThrow("History cursor is not in this session");
					// Every asset a frame refers to reads back the same from both.
					const ids = new Set<string>();
					for (const found of rust.snapshot().matchAll(/"id":"([0-9a-f]{64})"/g)) ids.add(found[1]);
					for (const id of ids) {
						expect(JSON.parse(rust.assetPayload(id)!), `${name} asset ${id}`).toEqual(service.readAsset(id));
						expect(JSON.parse(rust.asset(id)!)).toEqual(service.readAsset(id)!.asset);
					}
				});
			}
			expect(compared.length).toBeGreaterThan(30);
		},
	);
});
