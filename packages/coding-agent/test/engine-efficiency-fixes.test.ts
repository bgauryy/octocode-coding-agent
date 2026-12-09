import type { AgentLoopConfig, AgentMessage } from "@octocodeai/octocode-agent-core";
import type { Model } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { equalAsJson } from "../src/core/runtime-agent/event-port.ts";
import { buildRunSpec, RunState } from "../src/core/runtime-agent/index.ts";
import { turnBegin } from "../src/core/runtime-agent/turn-ports.ts";
import { parseHostRuntimeFrame } from "@octocodeai/octocode-contracts/host-ports";

const model = { api: "openai-responses", provider: "fixture", id: "mock" } as Model<"openai-responses">;
const user = (text: string, timestamp: number): AgentMessage => ({ role: "user", content: text, timestamp });

function firstTurn(prompts: AgentMessage[], mode: "prompt" | "continue", hostSteer: AgentMessage[] = []) {
	const config: AgentLoopConfig = {
		model,
		convertToLlm: (messages) => messages as never,
		getSteeringMessages: async () => hostSteer,
	};
	const context = { messages: [] as AgentMessage[], tools: [] };
	const run = new RunState(
		buildRunSpec(mode, "initial", prompts, context, config),
		prompts,
		context,
		config,
		() => {
			throw new Error("no model request expected");
		},
		new AbortController().signal,
		() => {},
	);
	return run;
}

describe("first turn keeps the steering the runtime queued before it began", () => {
	it("commits the runtime's steer after the prompt and the host's steer", async () => {
		const prompt = user("prompt", 1);
		const hostSteer = user("host steer", 2);
		const runtimeSteer = user("runtime steer", 3);
		const run = firstTurn([prompt], "prompt", [hostSteer]);
		const reply = await turnBegin(run, {
			turn: 1,
			first: true,
			pendingInput: [prompt, runtimeSteer],
			kind: "initial",
			promptCount: 1,
		});
		expect(reply.proceed).toBe(true);
		const texts = (reply.messages ?? []).map((m) => (m as { content: string }).content);
		expect(texts).toEqual(["prompt", "host steer", "runtime steer"]);
	});

	it("keeps a continue run's runtime steer, which has no promptCount", async () => {
		const runtimeSteer = user("runtime steer", 3);
		const run = firstTurn([], "continue");
		const reply = await turnBegin(run, { turn: 1, first: true, pendingInput: [runtimeSteer], kind: "steer" });
		expect((reply.messages ?? []).map((m) => (m as { content: string }).content)).toEqual(["runtime steer"]);
	});

	it("commits only the prompt when nothing else was queued", async () => {
		const prompt = user("prompt", 1);
		const run = firstTurn([prompt], "prompt");
		const reply = await turnBegin(run, { turn: 1, first: true, pendingInput: [prompt], kind: "initial" });
		expect((reply.messages ?? []).map((m) => (m as { content: string }).content)).toEqual(["prompt"]);
	});
});

describe("buildRunSpec", () => {
	it("does not copy the tool schemas the runtime never reads", () => {
		const config: AgentLoopConfig = { model, convertToLlm: () => [] };
		const spec = buildRunSpec("prompt", "initial", [], { messages: [], tools: [{ name: "t" } as never] }, config);
		expect("tools" in spec).toBe(false);
	});
});

describe("host frame validation", () => {
	const frame = (payload: unknown) => ({
		type: "host_call",
		callId: "c1",
		runId: "r1",
		port: "turn.poll",
		payload,
	});

	it("accepts valid frames repeatedly and still names the field a bad frame breaks", () => {
		for (let i = 0; i < 3; i++) expect(parseHostRuntimeFrame(frame({ turn: 1, hasMore: false })).ok).toBe(true);
		const bad = parseHostRuntimeFrame(frame({ turn: "x" }));
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.error).toContain("host_call turn.poll");
	});
});

describe("equalAsJson", () => {
	it("still treats undefined fields like the JSON copy does", () => {
		expect(equalAsJson({ a: 1, b: undefined }, { a: 1 })).toBe(true);
	});
});
