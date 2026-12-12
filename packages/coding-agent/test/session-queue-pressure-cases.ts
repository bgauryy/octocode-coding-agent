import { Type } from "typebox";
import assert from "node:assert/strict";
import { type AgentMessage, type AgentTool, inputCommitter, commitInputBatch } from "@octocodeai/octocode-agent-core";
import { getCurrentTools } from "@octocodeai/octocode-ai";
import { RuntimeAgent } from "../src/core/runtime-agent/index.ts";
import { restoreUnreadInput } from "../src/core/runtime-agent/restore.ts";
import { SessionInputQueue } from "../src/core/agent-session/input-queue.ts";
import { type AgentHooksHost, installAgentInputPreparation } from "../src/core/agent-session/agent-hooks.ts";
import { SessionBash } from "../src/core/agent-session/bash.ts";
import { withInputOrigin, inputOrigin } from "../src/core/input-origin.ts";
import type { CustomMessage } from "../src/core/messages.ts";

class Probe extends RuntimeAgent {
	config() {
		return this.createLoopConfig();
	}
}

function fixture() {
	const agent = new Probe({
		runtime: {
			run: async () => {
				throw new Error("unexpected run");
			},
		},
		steeringMode: "all",
		followUpMode: "all",
		streamFn: () => {
			throw new Error("unexpected model");
		},
	});
	const changes: string[][] = [];
	const gated: string[] = [];
	let fail = true;
	const host = {
		session: {
			agent,
			model: { input: ["text"] },
			isStreaming: true,
			featureHost: {
				hasHandlers: () => true,
				emitUserInput: async ({ text }: { text: string }) => {
					gated.push(text);
					if (text === "throw" && fail) {
						fail = false;
						throw new Error("gate failed");
					}
					return { block: text === "block" };
				},
			},
		},
		emit: () => changes.push(inputs.queuedInputs.map((row) => row.id)),
		run: {},
		tools: {},
		expandMentionSkills: () => [{ type: "text", text: "expanded" }],
	};
	const inputs: SessionInputQueue = new SessionInputQueue(host as never);
	installAgentInputPreparation({ ...host, inputs } as unknown as AgentHooksHost);
	return { inputs, agent, config: agent.config(), changes, gated };
}

export async function verifySessionDelivery() {
	const { inputs, agent, config, changes, gated } = fixture();
	await withInputOrigin("web", async () => {
		for (const text of ["accepted", "block", "throw", "later"])
			await inputs.queue("followUp", text, undefined, { text, source: "rpc", expandedPaths: new Set() });
	});
	const messages = await config.getFollowUpMessages!();
	changes.length = 0;
	const recorded: AgentMessage[] = [];
	const commit = () => inputCommitter({ messages: [], tools: [] }, recorded, async () => {});
	await withInputOrigin("terminal", async () => {
		await assert.rejects(
			commitInputBatch({ kind: "followUp", messages }, [], config, undefined, commit(), config.onInputSelected),
			/gate failed/,
		);
		assert.equal(inputOrigin(), "web");
	});
	assert.deepEqual(changes, [[], ["q3", "q4"]]);
	assert.deepEqual(agent.peekQueuedMessages(), messages.slice(2));
	assert.deepEqual(
		inputs.queuedInputs.map((row) => row.source),
		["rpc", "rpc"],
	);
	assert.equal(recorded.length, 1);
	await withInputOrigin("terminal", async () => {
		const retry = { kind: "followUp" as const, messages: await config.getFollowUpMessages!() };
		await commitInputBatch(retry, [], config, undefined, commit(), config.onInputSelected);
		assert.equal(inputOrigin(), "web");
	});
	assert.deepEqual(gated, ["accepted", "block", "throw", "throw", "later"]);
	assert.equal(recorded.length, 3);
	assert.equal(inputs.pendingMessageCount, 0);
}

export async function verifyFailedSelection() {
	const { inputs, config, gated } = fixture();
	await inputs.queue("steer", "one", undefined, { text: "one", source: "rpc", expandedPaths: new Set() });
	const batch = async () => ({ kind: "steer" as const, messages: await config.getSteeringMessages!() });
	const commit = (fail = false) =>
		inputCommitter({ messages: [], tools: [] }, [], async (event) => {
			if (fail && event.type === "message_end") throw new Error("write failed");
		});
	await assert.rejects(
		commitInputBatch(await batch(), [], config, undefined, commit(), (selected) => {
			config.onInputSelected!(selected);
			throw new Error("selection failed");
		}),
		/selection failed/,
	);
	assert.deepEqual(inputs.steeringMessages, ["one"]);
	await assert.rejects(
		commitInputBatch(await batch(), [], config, undefined, commit(true), config.onInputSelected),
		/write failed/,
	);
	const retry = await batch();
	const message = retry.messages[0];
	assert(message.role === "user");
	assert.deepEqual(message.content, [{ type: "text", text: "one" }]);
	await commitInputBatch(retry, [], config, undefined, commit(), config.onInputSelected);
	assert.deepEqual(message.content, [
		{ type: "text", text: "one" },
		{ type: "text", text: "expanded" },
	]);
	assert.deepEqual(gated, ["one", "one"]);
	await inputs.queue("steer", "abort", undefined, { text: "abort", source: "rpc" });
	assert.equal(
		await commitInputBatch(await batch(), [], config, AbortSignal.abort(), commit(), config.onInputSelected),
		true,
	);
	assert.deepEqual(inputs.steeringMessages, ["abort"]);
}

export async function verifyMailIndex() {
	const { inputs, agent, config } = fixture();
	const details = { id: 1 };
	const mail = (text: string): CustomMessage => ({
		role: "custom",
		customType: "mail",
		content: text,
		display: false,
		details,
		timestamp: 1,
	});
	const first = mail("a"),
		second = mail("b");
	agent.steer(first);
	inputs.noteQueuedCustomMessage(first, true);
	agent.followUp(second);
	inputs.noteQueuedCustomMessage(second, false);
	assert(inputs.hasWaitingCustomMessages);
	assert(!inputs.replaceQueuedCustomMessage({ ...details }, "incorrect"));
	const messages = await config.getSteeringMessages!();
	config.onInputSelected!({ kind: "steer", messages });
	assert(!inputs.hasWaitingCustomMessages);
	assert(inputs.replaceQueuedCustomMessage(details, "updated"));
	assert.equal(first.content, "a");
	assert.equal(second.content, "updated");
	config.restoreQueuedMessages!("steer", messages);
	assert(inputs.hasWaitingCustomMessages);
	agent.removeQueuedMessage(first);
	assert(!inputs.hasWaitingCustomMessages);
	assert(inputs.isCustomMessageQueued(details));
	inputs.clear();
	assert(!inputs.isCustomMessageQueued(details));
}

export async function verifyToolCommitReads() {
	let reads = 0;
	const user = (timestamp: number): AgentMessage => ({ role: "user", timestamp, content: "text" });
	const messages = new Proxy(
		Array.from({ length: 1000 }, (_, i) => user(i)),
		{
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			},
		},
	);
	let tools: AgentTool[] = [];
	const context = { messages, tools };
	const recorded: AgentMessage[] = [];
	const commit = inputCommitter(
		context,
		recorded,
		async () => {},
		() => tools,
	);
	for (let i = 0; i < 100; i++) await commit([user(i)]);
	assert(reads < 1200);
	tools = [
		{
			name: "read",
			description: "read",
			label: "Read",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		},
	];
	await commit([user(101)]);
	assert.deepEqual(
		getCurrentTools(recorded).map((tool) => tool.name),
		["read"],
	);
	tools = [];
	await commit([{ role: "system", content: "updated", timestamp: 102 }]);
	assert.deepEqual(getCurrentTools(recorded), []);
	context.messages = [
		{
			role: "system",
			content: "reloaded",
			timestamp: 103,
			toolsAdded: [{ name: "other", description: "other", parameters: { type: "object", properties: {} } }],
		},
	] as AgentMessage[];
	await commit([user(104)]);
	assert.deepEqual(getCurrentTools(context.messages), []);
}

export function verifyUnreadRestore() {
	const held = Array.from({ length: 150000 }, (_, timestamp): AgentMessage => ({
		role: "user",
		timestamp,
		content: "text",
	}));
	let restored: AgentMessage[] = [];
	restoreUnreadInput({
		config: {
			restoreQueuedMessages: (_kind: string, items: AgentMessage[]) => {
				restored = items;
			},
		},
		pending: { kind: "steer", messages: held },
		unreadSteering: held.map((message) => ({ ...message })),
		unreadFollowUps: [],
	} as never);
	assert.equal(restored.length, held.length);
	assert.equal(restored.at(-1), held.at(-1));
}

export function verifyBashRecovery() {
	const written: string[] = [];
	let fail = true;
	const bash = new SessionBash({
		session: {
			isStreaming: true,
			sessionManager: {
				appendMessage({ command }: { command: string }) {
					if (fail && command === "second") {
						fail = false;
						throw new Error("write failed");
					}
					written.push(command);
				},
			},
		},
		refreshContext: () => {},
	} as never);
	for (const command of ["first", "second", "third"])
		bash.record(command, { output: "ok", exitCode: 0, cancelled: false, truncated: false });
	assert.throws(() => bash.flushPending(), /write failed/);
	assert(bash.hasPendingMessages);
	bash.flushPending();
	assert(!bash.hasPendingMessages);
	assert.deepEqual(written, ["first", "second", "third"]);
}

export function verifyDeferredMail() {
	const written: string[] = [];
	const events: string[] = [];
	let fail = true;
	let refresh = 0;
	const mail = (content: string): CustomMessage => ({
		role: "custom",
		customType: "report",
		content,
		display: false,
		timestamp: 1,
	});
	const queue: SessionInputQueue = new SessionInputQueue({
		session: {
			sessionManager: {
				appendCustomMessageEntry(_type: string, content: string) {
					if (fail && content === "second") {
						fail = false;
						queue.addPendingCustomMessage(mail("later"));
						throw new Error("write failed");
					}
					written.push(content);
					return String(written.length);
				},
			},
		},
		emit: ({ type }: { type: string }) => events.push(type),
		refreshContext() {
			refresh++;
			events.push("refresh");
		},
	} as never);
	for (const content of ["first", "second", "third"]) queue.addPendingCustomMessage(mail(content));
	assert.throws(() => queue.flushPendingCustomMessages(), /write failed/);
	assert.deepEqual(events, ["message_start", "message_end", "refresh"]);
	assert.deepEqual(
		queue.pendingCustomMessages.map((item) => item.content),
		["second", "third", "later"],
	);
	queue.flushPendingCustomMessages();
	assert.equal(refresh, 2);
	assert.equal(events.length, 10);
	assert.equal(events.at(-1), "refresh");
	assert.deepEqual(written, ["first", "second", "third", "later"]);
}

export async function verifyRuntimeEcho() {
	const { RunState } = await import("../src/core/runtime-agent/run-state.ts");
	const { deliverRuntimeEvent } = await import("../src/core/runtime-agent/event-port.ts");
	const run = new RunState(
		{ inputKind: "initial" } as never,
		[],
		{ messages: [] },
		{} as never,
		() => {
			throw new Error("no model");
		},
		new AbortController().signal,
		async () => {
			throw new Error("duplicate announcement");
		},
	);
	const user = (timestamp: number): AgentMessage => ({ role: "user", timestamp, content: "hello" });
	const echo = async (timestamp: number) => {
		for (const type of ["message_start", "message_end"] as const) {
			await deliverRuntimeEvent(run, { ack: true, event: { type, message: user(timestamp) } });
		}
	};
	for (let i = 0; i < 5000; i++) run.announced.push(user(i));
	await echo(12);
	await echo(0);
	assert.equal(run.announced[0], undefined);
	assert.equal(run.announced[12], undefined);
	for (let i = 1; i < 5000; i++) if (i !== 12) await echo(i);
	assert.equal(run.announced.length, 0);
	run.announced.push(user(0), user(0));
	await echo(0);
	await echo(0);
	assert.equal(run.announced.length, 0);
}

export async function verifyCarriedLines() {
	const { BridgeQueue } = await import("../src/modes/rust-tui/queue.ts");
	const { disposeApplicationPort } = await import("../src/core/application/index.ts");
	const delivered: string[] = [];
	const notices: string[] = [];
	let fail = true;
	let carried: string[] = [];
	const session = {
		sessionId: "queue-test",
		getQueuedInputs: () => [],
		isCompacting: false,
		async prompt(text: string) {
			if (fail && text === "fail") {
				fail = false;
				throw new Error("cannot admit");
			}
			delivered.push(text);
		},
	};
	const queue = new BridgeQueue({
		session,
		send: (frame: { items: { text: string; carried: boolean }[] }) => {
			carried = frame.items.filter((item) => item.carried).map((item) => item.text);
		},
		notice: (message: string) => notices.push(message),
	} as never);
	try {
		queue.carry({ steering: ["first", "fail", "edit"], followUp: ["last"] });
		queue.hold("held", "followUp");
		const editing = queue.items().find((item) => item.text === "edit")!;
		assert(queue.holdForEdit(editing.id));
		await queue.sendCarried();
		assert.deepEqual(delivered, ["first"]);
		assert.match(notices[0], /2 queued messages/);
		assert.deepEqual(carried, ["fail", "edit", "last"]);
		await queue.sendCarried();
		assert.deepEqual(delivered, ["first", "fail", "last"]);
		assert(!queue.hasCarried());
		queue.release(editing.id, "edited");
		await queue.sendCarried();
		assert.deepEqual(delivered, ["first", "fail", "last", "edited"]);
		assert.deepEqual(
			queue.items().map((item) => item.text),
			["held"],
		);
	} finally {
		queue.dispose();
		disposeApplicationPort(session as never);
	}
}
