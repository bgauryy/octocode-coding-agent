import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { ApplicationEvent, ApplicationFrame } from "@octocodeai/octocode-contracts";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { withInputOrigin } from "../src/core/input-origin.ts";
import { claimNextSteps } from "../src/core/runtime-agent/next-steps.ts";
import type { RuntimeRunSpec } from "../src/core/runtime-agent/ports.ts";
import { RuntimeAgent } from "../src/core/runtime-agent/runtime-agent.ts";
import { TerminalNextSteps } from "../src/modes/rust-tui/next-steps.ts";

const steps = ["Parser", "Privacy", "Release"].map((label) => ({
	label,
	prompt: "Review " + label,
	reason: "Check " + label,
}));
const spec = { mode: "prompt", inputKind: "initial" } as RuntimeRunSpec;
const prompts: AgentMessage[] = [{ role: "user", content: [{ type: "text", text: "Check JSON" }], timestamp: 1 }];
const frame = (event: ApplicationEvent): ApplicationFrame => ({
	type: "event",
	protocolVersion: 1,
	at: 0,
	cursor: { sessionId: "s", epoch: "e", sequence: 1 },
	event,
});
const done = frame({ type: "run.settled", runId: "r", aborted: false, outcome: { status: "completed" } });
function fixture(enabled?: boolean, trusted = true, api = "openai-completions", ui = new TerminalNextSteps()) {
	const agent = new RuntimeAgent({
		runtime: {
			run: () => {
				throw new Error("Unexpected run");
			},
		},
		streamFn: () => {
			throw new Error("Unexpected stream");
		},
	});
	const session = {
		agent,
		isIdle: true,
		sessionId: "s",
		model: { api },
		getActiveToolNames: () => ["file"],
		getQueuedInputs: () => [],
		getToolDefinition: () => undefined,
		settingsManager: {
			isProjectTrusted: () => trusted,
			getGlobalSettings: () => (enabled === undefined ? {} : { terminal: { nextSteps: enabled } }),
		},
		sessionManager: { getSessionId: () => "s", getBranch: () => [] },
	} as unknown as AgentSession;
	const begin = <T>(fn: () => T) => ui.start(session, "sub", "Check JSON", fn);
	function answer() {
		const slot = begin(() => claimNextSteps(agent, spec, prompts));
		if (!slot) throw new Error("Expected eligible request");
		ui.forwarded(frame({ type: "run.started", runId: "r" }));
		ui.forwarded(
			frame({
				type: "message.completed",
				message: { role: "assistant", text: "Done.", status: "completed", complete: true, id: "m", stopReason: "stop" },
			}),
		);
		slot.steps = steps;
		return slot;
	}
	return { ui, agent, begin, answer, session };
}

describe("terminal-only next message drafts", () => {
	it("compares the typed body after source tagging and refuses a nonterminal source", () => {
		const { agent, begin } = fixture();
		const tagged = (source: string) =>
			begin(() =>
				claimNextSteps(agent, spec, [
					{
						role: "user",
						timestamp: 1,
						content: [{ type: "text", text: source + "\nCheck JSON" }],
					},
				]),
			);
		expect(tagged("[src terminal:terminal ✓proven via terminal] t4")).toBeDefined();
		expect(tagged("[src external:rpc ✓proven via socket] t1")).toBeUndefined();
	});
	it("keeps the same run across a rate-limit wait before dispatch", () => {
		const { ui, answer } = fixture();
		answer();
		ui.forwarded(frame({ type: "session.status", status: "retrying", retry: { kind: "cooldown", label: "Waiting" } }));
		ui.forwarded(frame({ type: "session.status", status: "idle" }));
		expect(ui.forwarded(done)?.steps).toEqual(steps);
	});
	it("publishes once after the matching message and successful settlement", () => {
		const { ui, answer } = fixture();
		const slot = answer();
		expect(ui.forwarded(done)).toEqual({
			type: "host.nextSteps",
			sessionId: "s",
			runId: "r",
			messageId: "m",
			submitId: "sub",
			steps,
		});
		expect(slot.active()).toBe(false);
		expect(ui.forwarded(done)).toBeUndefined();
	});
	it.each<ApplicationEvent>([
		{ type: "run.started", runId: "replacement" },
		{ type: "run.settled", runId: "r", aborted: true, outcome: { status: "aborted" } },
		{ type: "run.settled", runId: "r", aborted: false, outcome: { status: "completed", warning: "Pending journal" } },
		{ type: "run.settled", runId: "other", aborted: false, outcome: { status: "completed" } },
		{ type: "run.settled", runId: "r", aborted: false },
		{ type: "queue.changed", steering: ["wait"], followUp: [] },
		{ type: "session.status", status: "retrying" },
		{ type: "session.status", status: "compacting" },
	])("discards stale offers after %o", (event) => {
		const { ui, answer } = fixture();
		const slot = answer();
		expect(ui.forwarded(frame(event))).toBeUndefined();
		expect(slot.active()).toBe(false);
		expect(ui.forwarded(done)).toBeUndefined();
	});
	it("defaults on only for supported model paths in a trusted terminal", () => {
		for (const api of ["anthropic-messages", "openai-completions"]) {
			const { answer, ui } = fixture(undefined, true, api);
			answer();
			expect(ui.forwarded(done)?.steps).toEqual(steps);
			const off = fixture(false, true, api);
			expect(off.begin(() => claimNextSteps(off.agent, spec, prompts))).toBeUndefined();
		}
		const other = fixture(undefined, true, "openai-responses");
		expect(other.begin(() => claimNextSteps(other.agent, spec, prompts))).toBeUndefined();
	});
	it("requires trust, terminal origin and the same plain prompt on the initiating agent", async () => {
		for (const [enabled, trusted] of [
			[false, true],
			[true, false],
			[undefined, false],
		]) {
			const { agent, begin } = fixture(enabled, trusted);
			expect(begin(() => claimNextSteps(agent, spec, prompts))).toBeUndefined();
		}
		const { agent, begin } = fixture();
		expect(claimNextSteps(agent, spec, prompts)).toBeUndefined();
		for (const origin of ["rpc", "web", "acp"] as const)
			expect(withInputOrigin(origin, () => begin(() => claimNextSteps(agent, spec, prompts)))).toBeUndefined();
		expect(
			begin(() => claimNextSteps(agent, spec, [{ role: "user", content: "changed", timestamp: 1 }])),
		).toBeUndefined();
		expect(
			begin(() =>
				claimNextSteps(agent, spec, [
					{
						role: "user",
						content: [
							{ type: "text", text: "Check JSON" },
							{ type: "image", data: "abc", mimeType: "image/png" },
						],
						timestamp: 1,
					},
				]),
			),
		).toBeUndefined();
		await begin(async () => {
			await Promise.resolve();
			expect(claimNextSteps(fixture().agent, spec, prompts)).toBeUndefined();
			const slot = claimNextSteps(agent, spec, prompts);
			expect(slot).toBeDefined();
			if (slot) slot.steps = steps;
			expect(claimNextSteps(agent, { ...spec, mode: "continue" }, [])).toBeUndefined();
			expect(slot?.steps).toBeUndefined();
		});
	});
});

describe("delayed terminal drafts", () => {
	function pending() {
		const result = Promise.withResolvers<typeof steps | undefined>();
		const jobs: Promise<void>[] = [];
		const offer = vi.fn();
		const draft = vi.fn(
			(_session: AgentSession, _question: string, _answer: string, _signal: AbortSignal) => result.promise,
		);
		const ui = new TerminalNextSteps({ run: (work) => jobs.push(work()), closed: () => false, offer, draft });
		const f = fixture(undefined, true, "anthropic-messages", ui);
		const slot = f.answer();
		slot.steps = undefined;
		slot.fallbackAnswer = "A completed recommendation. ".repeat(8);
		return { ...f, slot, result, jobs, offer, draft };
	}
	it("makes one detached request only for a missing offer after settlement", async () => {
		const { ui, session, slot, draft, result, offer, jobs } = pending();
		expect(draft).not.toHaveBeenCalled();
		expect(ui.forwarded(done)).toBeUndefined();
		expect(ui.forwarded(done)).toBeUndefined();
		expect(draft).toHaveBeenCalledExactlyOnceWith(session, "Check JSON", slot.fallbackAnswer, expect.any(AbortSignal));
		expect(offer).not.toHaveBeenCalled();
		result.resolve(steps);
		await Promise.all(jobs);
		expect(offer).toHaveBeenCalledExactlyOnceWith({
			type: "host.nextSteps",
			sessionId: "s",
			submitId: "sub",
			runId: "r",
			messageId: "m",
			steps,
		});
		expect(slot.active()).toBe(false);
	});
	it("uses the existing three choices without scheduling a second call", () => {
		const { ui, slot, draft } = pending();
		slot.steps = steps;
		expect(ui.forwarded(done)?.steps).toEqual(steps);
		expect(draft).not.toHaveBeenCalled();
	});
	it("skips failed settlement and missing answer candidates", () => {
		const failed = pending();
		failed.ui.forwarded(frame({ type: "run.settled", runId: "r", aborted: true, outcome: { status: "aborted" } }));
		expect(failed.draft).not.toHaveBeenCalled();
		const brief = pending();
		brief.slot.fallbackAnswer = undefined;
		brief.ui.forwarded(done);
		expect(brief.draft).not.toHaveBeenCalled();
	});
	it.each(["clear", "new submission", "queue", "reset"])("aborts a late result on %s", async (reason) => {
		const { ui, session, draft, result, offer, jobs } = pending();
		ui.forwarded(done);
		if (reason === "new submission") ui.start(session, "other", "New", () => {});
		else if (reason === "queue") ui.forwarded(frame({ type: "queue.changed", steering: ["wait"], followUp: [] }));
		else if (reason === "reset") ui.forwarded(frame({ type: "run.started", runId: "later" }));
		else ui.clear();
		expect(draft.mock.calls[0][3].aborted).toBe(true);
		result.resolve(steps);
		await Promise.all(jobs);
		expect(offer).not.toHaveBeenCalled();
	});
	it("never retries an empty result", async () => {
		const { ui, draft, result, offer, jobs } = pending();
		ui.forwarded(done);
		result.resolve(undefined);
		await Promise.all(jobs);
		ui.forwarded(done);
		expect(draft).toHaveBeenCalledTimes(1);
		expect(offer).not.toHaveBeenCalled();
	});
});
