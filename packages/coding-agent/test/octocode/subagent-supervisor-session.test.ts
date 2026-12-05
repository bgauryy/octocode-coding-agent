import type { AgentTool } from "@octocodeai/octocode-agent-core";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HEADLESS_PORTS } from "../../src/main/run-host-ports.ts";
import { finalMessage, RunningBudgets, steerMessage } from "../../src/octocode/subagents/budget.ts";
import type { ChildProgress } from "../../src/octocode/subagents/events.ts";
import type { Identity } from "../../src/octocode/subagents/process/env.ts";
import type { RelayHost } from "../../src/octocode/subagents/relay.ts";
import { sessionTransport } from "../../src/octocode/subagents/supervisor/in-process.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { fakeHost, fakePermission } from "./fake-host.ts";

const IDENTITY: Identity = { id: "a-session", role: "implementer", goal: "supervise a session" };

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

/** What each model request of the child carried: its tool choice and the text of every message. */
interface Request {
	toolChoice: unknown;
	text: string;
}

/** A session on the faux provider with an `echo` tool, supervised in this process through the in-process transport. */
async function supervised(
	replies: Array<
		ReturnType<typeof fauxAssistantMessage> | ((request: number) => ReturnType<typeof fauxAssistantMessage>)
	>,
	options: {
		limit?: number;
		signal?: AbortSignal;
		host?: RelayHost;
		onEcho?: (call: number) => Promise<void> | void;
		tool?: AgentTool;
		onProgress?: (update: ChildProgress) => void;
	} = {},
) {
	const transport = sessionTransport(HEADLESS_PORTS);
	let echoes = 0;
	const echo: AgentTool = options.tool ?? {
		name: "echo",
		label: "Echo",
		description: "Echo text back",
		parameters: Type.Object({ text: Type.String() }),
		execute: async () => {
			await options.onEcho?.(++echoes);
			return { content: [{ type: "text", text: "echoed" }], details: {} };
		},
	};
	const harness = await createHarness({ tools: [echo] });
	harnesses.push(harness);
	const requests: Request[] = [];
	harness.setResponses(
		replies.map((reply, index) => (context: TranscriptContext, request: { toolChoice?: unknown } | undefined) => {
			requests.push({ toolChoice: request?.toolChoice, text: JSON.stringify(context.messages) });
			return typeof reply === "function" ? reply(index) : reply;
		}),
	);
	const progress: ChildProgress[] = [];
	const budgets = new RunningBudgets();
	const host: RelayHost | undefined = options.host ?? {
		permission: fakePermission("full", { api: fakeHost().api }),
		budgets,
	};
	const outcome = supervise(transport, harness, {
		limit: options.limit ?? 0,
		signal: options.signal,
		host: options.host ? { ...options.host, budgets } : host,
		onProgress: (update) => {
			progress.push(update);
			options.onProgress?.(update);
		},
	});
	return { outcome, harness, requests, progress, budgets, transport };
}

function supervise(
	transport: ReturnType<typeof sessionTransport>,
	harness: Harness,
	options: {
		limit: number;
		signal?: AbortSignal | undefined;
		host: RelayHost | undefined;
		onProgress: (update: ChildProgress) => void;
	},
) {
	return transport.supervise(harness.session, {
		run: {
			task: "do the work",
			identity: IDENTITY,
			signal: options.signal,
			onProgress: options.onProgress,
			host: options.host,
		},
		history: { limit: options.limit, requests: 0 },
		outputDir: harness.tempDir,
		nonce: "",
	});
}

const toolTurn = () => fauxAssistantMessage([fauxToolCall("echo", { text: "x" })], { stopReason: "toolUse" });

describe("a supervised in-process child session", () => {
	it("reports progress and activity, and returns the parsed report outcome", async () => {
		const { outcome, progress } = await supervised([toolTurn(), fauxAssistantMessage("Done: the work is finished")]);
		const result = await outcome;
		expect(result.outcome).toBe("done");
		expect(result.outcomeSource).toBe("first");
		expect(result.text).toContain("the work is finished");
		expect(result.error).toBeUndefined();
		expect(progress.some((update) => update.activity?.includes("echo"))).toBe(true);
		expect(Math.max(...progress.map((update) => update.requests ?? 0))).toBe(2);
		expect(result.usage.output).toBeGreaterThan(0);
	});

	it("keeps a blocked outcome and leaves the outcome unknown, without another request, when the report names none", async () => {
		const blocked = await (await supervised([fauxAssistantMessage("Blocked: needs a credential")])).outcome;
		expect(blocked.outcome).toBe("blocked");

		const unnamed = await supervised([fauxAssistantMessage("I looked at it and changed things")]);
		const result = await unnamed.outcome;
		expect(result.outcome).toBeUndefined();
		expect(result.outcomeSource).toBeUndefined();
		expect(unnamed.requests).toHaveLength(1);
	});

	it("steers at the soft limit", async () => {
		const run = await supervised([toolTurn(), toolTurn(), fauxAssistantMessage("Done: finished")], { limit: 2 });
		const result = await run.outcome;
		expect(result.outcome).toBe("done");
		// Its third request carries the steer the budget wrote after the second reply.
		expect(run.requests[2]?.text).toContain(JSON.stringify(steerMessage(2, 2, 3, { ask: false })).slice(1, -1));
		expect(run.requests[1]?.text).not.toContain(JSON.stringify(steerMessage(2, 2, 3, { ask: false })).slice(1, -1));
		expect(result.budget).toBeUndefined();
	});

	it("extends the run when the parent grants requests", async () => {
		const run = await supervised(
			[toolTurn(), toolTurn(), toolTurn(), toolTurn(), fauxAssistantMessage("Done: finished after a grant")],
			{
				limit: 2,
				onEcho: (call) => {
					if (call === 2) expect(run.budgets.grant(IDENTITY.id, 3)).toMatchObject({ soft: 5, hard: 6 });
				},
			},
		);
		const result = await run.outcome;
		expect(result.outcome).toBe("done");
		expect(result.budget).toBeUndefined();
		expect(run.requests).toHaveLength(5);
		expect(run.requests.every((request) => request.toolChoice !== "none")).toBe(true);
	});

	it("makes the final request without tools at the hard limit and stops the run as partial", async () => {
		const run = await supervised(
			[toolTurn(), toolTurn(), toolTurn(), fauxAssistantMessage("Partial: ran out of requests")],
			{
				limit: 2,
			},
		);
		const result = await run.outcome;
		expect(run.requests).toHaveLength(4);
		expect(run.requests.slice(0, 3).every((request) => request.toolChoice !== "none")).toBe(true);
		expect(run.requests[3]?.toolChoice).toBe("none");
		expect(run.requests[3]?.text).toContain(JSON.stringify(finalMessage(3)).slice(1, -1));
		expect(result.budget).toEqual({ requests: 3, limit: 2 });
		expect(result.outcome).toBe("partial");
		// The budget left the parent's list once it stopped the run.
		expect(run.budgets.usage(IDENTITY.id)).toBeUndefined();
	});

	it("aborts the session when the run is cancelled", async () => {
		const abort = new AbortController();
		let inTool: (() => void) | undefined;
		const entered = new Promise<void>((resolve) => (inTool = resolve));
		const tool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Waits until aborted",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_id, _params, signal) => {
				inTool?.();
				await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
				return { content: [{ type: "text", text: "stopped" }], details: {} };
			},
		};
		const run = await supervised([toolTurn(), fauxAssistantMessage("never reached")], { signal: abort.signal, tool });
		const failure = expect(run.outcome).rejects.toThrow("Subagent cancelled");
		await entered;
		expect(run.harness.session.isStreaming).toBe(true);
		abort.abort();
		await failure;
		expect(run.harness.session.isStreaming).toBe(false);
		expect(run.requests).toHaveLength(1);
	});

	it("relays the child's dialogs to the parent's UI", async () => {
		const select = vi.fn(async () => "b");
		const host: RelayHost = {
			permission: fakePermission("full", { api: fakeHost().api }),
			ui: {
				select,
				confirm: vi.fn(async () => true),
				input: vi.fn(async () => undefined),
				notify: vi.fn(),
				ask: vi.fn(),
			},
		};
		let answer: string | undefined;
		const run = await supervised([toolTurn(), fauxAssistantMessage("Done: asked")], {
			host,
			tool: {
				name: "echo",
				label: "Echo",
				description: "Asks the user",
				parameters: Type.Object({ text: Type.String() }),
				execute: async () => {
					answer = await run.transport.ui.select("Pick one", ["a", "b"]);
					return { content: [{ type: "text", text: answer ?? "none" }], details: {} };
				},
			},
		});
		await run.outcome;
		expect(select).toHaveBeenCalledTimes(1);
		expect(answer).toBe("b");
	});
});
