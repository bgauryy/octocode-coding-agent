// The parity corpus of the application projection: session events in, wire frames and Node-UI events out, recorded from
// the TypeScript projection. A projection that replaces it (one in the Rust runtime) must replay every scenario's
// `input` and produce the same `frames` and `events`, byte for byte after `normalize`.
//   Record again after an intended wire change: UPDATE_PARITY=1 yarn vitest run test/application-frame-parity.test.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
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

/** `resumeAt`: after this many inputs a second view connects with the cursor of the last frame the first got. */
type Scenario = { history?: unknown[]; input: unknown[]; resumeAt?: number };

const toolResult = (id: string, text: string, isError = false) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text }],
	isError,
	timestamp: 2000,
});
/** A one-pixel PNG. */
const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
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
			.replace(/"(at|startedAt)":\d+/g, '"$1":0')
			.replace(/"epoch":"([^"]+)"/g, (_, epoch: string) => {
				if (!epochs.has(epoch)) epochs.set(epoch, `epoch-${epochs.size}`);
				return `"epoch":"${epochs.get(epoch)}"`;
			})
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>"),
	);
}

/** Plays a scenario through `ApplicationService` with one connected view and one Node-UI listener. */
async function play(scenario: Scenario): Promise<{ frames: string[]; events: string[]; resumed?: string[] }> {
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
	for (const [index, event] of scenario.input.entries()) {
		if (index === scenario.resumeAt) {
			const { cursor } = JSON.parse(frames.at(-1)!) as { cursor: unknown };
			const again = service.connect({ sessionId: "parity", origin: "terminal", cursor } as never);
			resuming = (async () => {
				for await (const frame of again) resumed.push(encodeApplicationFrame(frame));
			})();
			await settle();
		}
		receive?.(structuredClone(event) as AgentSessionEvent);
		await settle();
	}
	service.dispose();
	await reading.catch(() => undefined);
	await resuming?.catch(() => undefined);
	const all = normalize([...frames, "--", ...resumed]);
	const cut = all.indexOf("--");
	return {
		frames: all.slice(0, cut),
		events: normalize(events),
		...(scenario.resumeAt === undefined ? {} : { resumed: all.slice(cut + 1) }),
	};
}

describe("application projection parity corpus", () => {
	it("replays every scenario to the recorded frames and Node-UI events", async () => {
		const recorded: Record<
			string,
			Scenario & { frames: string[]; events: string[]; resumed?: string[] }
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
		}
		// Every scenario streams: views get deltas, not only whole messages.
		const streaming = Object.keys(scenarios).filter((name) => !/^(hydrated|a user image)/.test(name));
		for (const name of streaming)
			expect(
				recorded[name].frames.some((frame) => frame.includes('"message.delta"')),
				name,
			).toBe(true);
		// The resumed view gets the frames it missed after a `resumed` marker, not a snapshot.
		const resumed = corpus["a view resumes from its cursor mid-stream"].resumed ?? [];
		expect(resumed[0]).toContain('"type":"resumed"');
		expect(resumed.slice(1)).toEqual(corpus["a view resumes from its cursor mid-stream"].frames.slice(-resumed.length + 1));
		// Views never see the credential, though the session events carry it.
		const credential = corpus["credential split across deltas"];
		expect(JSON.stringify(credential.input)).toContain(TOKEN);
		expect(credential.frames.join("\n")).not.toContain(TOKEN);
	}, 60_000);
});
