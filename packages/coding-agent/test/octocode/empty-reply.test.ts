import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { FeatureSetup } from "../../src/core/features/index.ts";
import { EMPTY_REPLY_TYPE, registerEmptyReply } from "../../src/octocode/empty-reply.ts";
import { runningWorkOf } from "../../src/octocode/shared/running-work.ts";
import { sessionPhaseOf } from "../../src/octocode/shared/session-phase.ts";
import { testFeatures } from "../helpers/features.ts";
import { createHarness } from "../suite/harness.ts";

const noopTool = {
	name: "t",
	label: "t",
	description: "t",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
};

const empty = () => fauxAssistantMessage([]);

async function session(options: { isSubagent?: boolean; terminating?: boolean; note?: boolean } = {}) {
	let api: FeatureSetup | undefined;
	const harness = await createHarness({
		settings: { retry: { enabled: false } },
		tools: [
			options.terminating
				? { ...noopTool, execute: async () => ({ ...(await noopTool.execute()), terminate: true }) }
				: noopTool,
		],
		features: testFeatures([
			(setup) => {
				api = setup;
				if (options.note)
					setup.bus.on("before_agent_start", () => ({
						message: { customType: "octocode-memory", content: "a recalled note", display: false },
					}));
				registerEmptyReply(setup, { isSubagent: options.isSubagent ?? false });
			},
		]),
	});
	onTestFinished(() => harness.cleanup());
	return { harness, api: () => api! };
}

const nudges = (harness: Awaited<ReturnType<typeof session>>["harness"]) =>
	harness.session.messages.filter((m) => m.role === "custom" && m.customType === EMPTY_REPLY_TYPE);

afterEach(() => vi.restoreAllMocks());

describe("an empty reply to the user's input", () => {
	it("is asked once more and the run completes with the answer", async () => {
		const { harness } = await session();
		harness.setResponses([empty(), fauxAssistantMessage("the answer")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(2);
		expect(nudges(harness)).toHaveLength(1);
		expect(harness.session.lastRunOutcome?.status).toBe("completed");
	});

	it("is asked once more when a feature added context behind the prompt", async () => {
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const { harness } = await session({ note: true });
		harness.setResponses([empty(), empty(), fauxAssistantMessage("never asked")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.session.messages.map((m) => m.role).filter((role) => role !== "system")).toEqual([
			"user",
			"custom",
			"assistant",
			"custom",
			"assistant",
		]);
		expect(nudges(harness)).toHaveLength(1);
		expect(harness.session.lastRunOutcome?.status).toBe("failed");
	});

	it("counts a reply that only thinks as empty", async () => {
		const { harness } = await session();
		harness.setResponses([fauxAssistantMessage([fauxThinking("hmm")]), fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("counts a reply of blank text as empty, and one with text as an answer", async () => {
		const { harness } = await session();
		harness.setResponses([fauxAssistantMessage([fauxText("  \n")]), fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(2);
		const other = await session();
		other.harness.setResponses([fauxAssistantMessage([fauxThinking("x"), fauxText("done")])]);
		await other.harness.session.prompt("question");
		await other.harness.session.settled();
		expect(other.harness.faux.state.callCount).toBe(1);
	});

	it("after a second empty reply ends the run as failed, with no third request, and leaves the text to the run's report", async () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const { harness } = await session();
		harness.setResponses([empty(), empty(), fauxAssistantMessage("never asked")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.getPendingResponseCount()).toBe(1);
		const outcome = harness.session.lastRunOutcome;
		expect(outcome?.status).toBe("failed");
		expect(outcome?.errorMessage).toMatch(/twice/);
		// Print mode writes the recorded failure to stderr; a second copy here would show it twice.
		expect(stderr.mock.calls.map(([text]) => String(text)).join("")).not.toMatch(/twice/);
	});

	it("is not retried a second time when tool calls came between the empty replies", async () => {
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const { harness } = await session();
		harness.setResponses([
			empty(),
			fauxAssistantMessage([fauxToolCall("t", {})], { stopReason: "toolUse" }),
			empty(),
			fauxAssistantMessage("never asked"),
		]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(3);
		expect(nudges(harness)).toHaveLength(1);
		expect(harness.session.lastRunOutcome?.status).toBe("failed");
	});

	it("gets a new retry for the next user input", async () => {
		const { harness } = await session();
		harness.setResponses([empty(), fauxAssistantMessage("one"), empty(), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.settled();
		await harness.session.prompt("second");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(4);
		expect(nudges(harness)).toHaveLength(2);
	});

	it("keeps the request valid: the second request only appends a user turn to the first", async () => {
		const { harness } = await session();
		const requests: unknown[][] = [];
		const reply = (message: ReturnType<typeof fauxAssistantMessage>) => (context: { messages: unknown[] }) => {
			requests.push(structuredClone(context.messages));
			return message;
		};
		harness.setResponses([reply(empty()), reply(fauxAssistantMessage("answer"))]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(requests).toHaveLength(2);
		const [first, second] = requests as Array<Array<{ role: string; content: unknown }>>;
		expect(second.slice(0, first.length)).toEqual(first);
		expect(second.slice(first.length).map((m) => m.role)).toEqual(["assistant", "user"]);
		expect(JSON.stringify(second.at(-1))).toMatch(/no text and no tool call/);
		expect(harness.session.messages.map((m) => m.role).filter((role) => role !== "system")).toEqual([
			"user",
			"assistant",
			"custom",
			"assistant",
		]);
	});
});

describe("an empty reply that is not the user's to retry", () => {
	it.each([
		["a timer", "octocode-timer"],
		["a finished job", "octocode-bash-job"],
		["a child's report", "octocode-agent-result"],
		["mail", "octocode-internal-message"],
	])("ends quietly in a run %s woke", async (_name, customType) => {
		const { harness } = await session();
		harness.setResponses([empty(), fauxAssistantMessage("unexpected")]);
		await harness.session.sendCustomMessage({ customType, content: "it fired", display: true }, { triggerTurn: true });
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(1);
		expect(nudges(harness)).toHaveLength(0);
		expect(harness.session.lastRunOutcome?.status).toBe("completed");
	});

	it("ends quietly when a wake arrived after the user's input", async () => {
		const { harness } = await session();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("t", {})], { stopReason: "toolUse" }),
			empty(),
			fauxAssistantMessage("unexpected"),
		]);
		harness.session.subscribe((event) => {
			if (event.type === "tool_execution_end")
				void harness.session.sendCustomMessage(
					{ customType: "octocode-bash-job", content: "job done", display: true },
					{ deliverAs: "steer" },
				);
		});
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(nudges(harness)).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("leaves a subagent alone: its parent is told it ended without an answer", async () => {
		const { harness } = await session({ isSubagent: true });
		harness.setResponses([empty(), fauxAssistantMessage("unexpected")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.lastRunOutcome?.status).toBe("completed");
	});

	it.each([
		[
			"a background job",
			(api: FeatureSetup) => runningWorkOf(api).set("bash", [{ kind: "bash", id: "bash-1", title: "build" }]),
		],
		["a running subagent", (api: FeatureSetup) => runningWorkOf(api).setBackground(["sly-mantle"])],
		["a timer", (api: FeatureSetup) => runningWorkOf(api).set("timer", [{ kind: "timer", id: "#1", title: "check" }])],
		["a pending wake", (api: FeatureSetup) => sessionPhaseOf(api).setWakes("reports", ["child report"])],
	])("ends quietly while %s can still wake the session", async (_name, start) => {
		const { harness, api } = await session();
		start(api());
		harness.setResponses([empty(), fauxAssistantMessage("unexpected")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(1);
		expect(nudges(harness)).toHaveLength(0);
	});

	it.each([
		["a failed request", fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })],
		["a cut-off reply", fauxAssistantMessage([], { stopReason: "length" })],
		["an aborted reply", fauxAssistantMessage([], { stopReason: "aborted" })],
	])("does not retry %s", async (_name, reply) => {
		const { harness } = await session();
		harness.setResponses([reply, fauxAssistantMessage("unexpected")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(nudges(harness)).toHaveLength(0);
	});

	it("does not retry a run that a terminating tool ended", async () => {
		const { harness } = await session({ terminating: true });
		harness.setResponses([fauxAssistantMessage([fauxToolCall("t", {})], { stopReason: "toolUse" }), empty()]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(1);
		expect(nudges(harness)).toHaveLength(0);
	});

	it("leaves a continuation another handler already asked for to that handler", async () => {
		let continued = false;
		const harness = await createHarness({
			settings: { retry: { enabled: false } },
			features: testFeatures([
				(setup) => {
					setup.bus.on("agent_before_settle", () => {
						if (continued) return undefined;
						continued = true;
						return {
							continue: true,
							entries: [{ type: "custom_message" as const, customType: "hook", content: "go on", display: false }],
						};
					});
					registerEmptyReply(setup, { isSubagent: false });
				},
			]),
		});
		onTestFinished(() => harness.cleanup());
		harness.setResponses([empty(), empty(), fauxAssistantMessage("unexpected")]);
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(2);
		expect(nudges(harness)).toHaveLength(0);
	});

	it("does not retry while input is queued behind the run", async () => {
		const { harness } = await session();
		harness.setResponses([empty(), fauxAssistantMessage("second input answered")]);
		harness.session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant" && harness.faux.state.callCount === 1)
				void harness.session.followUp("next question");
		});
		await harness.session.prompt("question");
		await harness.session.settled();
		expect(nudges(harness)).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(2);
	});
});
