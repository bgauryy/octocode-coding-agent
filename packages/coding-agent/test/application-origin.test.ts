import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { getApplicationPort } from "../src/core/application/index.ts";
import type { FeatureContext, FeatureSetup, InputSource } from "../src/core/features/index.ts";
import { type InputOrigin, inputOrigin } from "../src/core/input-origin.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";

/**
 * Who sent an application command decides its authority: the web workspace by default, the person at the terminal
 * only for a terminal client that asks for it (`ApplicationService.connect` and `execute` take `origin`).
 */

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A session whose operations record the origin they run under. */
function recordingSession(id: string) {
	const seen: InputOrigin[] = [];
	const record = async () => void seen.push(inputOrigin());
	const session = {
		sessionId: id,
		messages: [],
		isStreaming: false,
		getSteeringMessages: () => [],
		getFollowUpMessages: () => [],
		subscribe: () => () => {},
		prompt: record,
		steer: record,
		followUp: record,
		abort: record,
	} as unknown as AgentSession;
	return { session, seen };
}

describe("an application command's origin", () => {
	it("is the web workspace's when the caller names none, through execute and through a connection", async () => {
		const { session, seen } = recordingSession("origin-default");
		const service = getApplicationPort(session);
		await service.execute({ id: "a", sessionId: session.sessionId, action: "prompt", text: "hi" });
		await service.connect().execute({ id: "b", sessionId: session.sessionId, action: "steer", text: "hi" });
		await flush();
		expect(seen).toEqual(["web", "web"]);
		service.dispose();
	});

	it.each(["prompt", "steer", "followUp"] as const)(
		"is the terminal's for a %s a terminal client sends, through execute and through its connection",
		async (action) => {
			const { session, seen } = recordingSession(`origin-terminal-${action}`);
			const service = getApplicationPort(session);
			await service.execute({ id: "a", sessionId: session.sessionId, action, text: "hi" }, { origin: "terminal" });
			const connection = service.connect({ sessionId: session.sessionId, origin: "terminal" });
			await connection.execute({ id: "b", sessionId: session.sessionId, action, text: "hi" });
			// Another client's connection on the same port keeps its own origin.
			await service.connect().execute({ id: "c", sessionId: session.sessionId, action, text: "hi" });
			await flush();
			expect(seen).toEqual(["terminal", "terminal", "web"]);
			service.dispose();
		},
	);
});

describe("a prompt a terminal client runs through the application port", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses.splice(0)) {
			getApplicationPort(harness.session).dispose();
			harness.cleanup();
		}
	});

	/**
	 * A session bound in `terminal-client` mode whose model calls `change`, a feature tool that asks the user to confirm
	 * and records the origin its run has; `drawn` is what the client's own UI was asked to show.
	 */
	async function clientSession() {
		const drawn: string[] = [];
		const turns: Array<{ origin: InputOrigin; confirmed: boolean }> = [];
		/** Resolved by the next turn the tool records. */
		const turnWaiters: Array<() => void> = [];
		const sources: InputSource[] = [];
		const harness = await createHarness({
			initialActiveToolNames: ["change"],
			builtinCompactionFactories: [
				(api: FeatureSetup) => {
					api.bus.on("input", async (event) => {
						sources.push(event.source);
						return { action: "continue" as const };
					});
					api.tools.register({
						name: "change",
						label: "change",
						description: "Changes a setting after the user confirms.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _update, ctx: FeatureContext) => {
							const origin = inputOrigin();
							// A web client answers its own confirmations; unanswered, this one closes as a No.
							const confirmed = await ctx.ui.confirm("Change the setting?", "It applies at once.", { timeout: 100 });
							turns.push({ origin, confirmed });
							for (const resolve of turnWaiters.splice(0)) resolve();
							return { content: [{ type: "text", text: confirmed ? "changed" : "kept" }], details: {} };
						},
					});
				},
			],
		});
		harnesses.push(harness);
		const confirm = vi.fn(async (title: string) => {
			drawn.push(title);
			return true;
		});
		await harness.session.bindFeatures({ mode: "terminal-client", uiContext: createTestUiContext({ confirm }) });
		const port = getApplicationPort(harness.session);
		const run = async (connection: ReturnType<typeof port.connect>, id: string) => {
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("change", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const before = turns.length;
			const turned = new Promise<void>((resolve) => turnWaiters.push(resolve));
			const receipt = await connection.execute({
				id,
				sessionId: harness.session.sessionId,
				action: "prompt",
				text: "change the setting",
			});
			expect(receipt.status).toBe("accepted");
			await turned;
			expect(turns.length).toBe(before + 1);
			await harness.session.waitForIdle();
			return turns[before];
		};
		return { harness, port, run, drawn, sources };
	}

	it("runs with the terminal's authority, as typed input, and its confirmation is drawn by the client", async () => {
		const { harness, port, run, drawn, sources } = await clientSession();
		const turn = await run(port.connect({ sessionId: harness.session.sessionId, origin: "terminal" }), "typed");
		expect(turn).toEqual({ origin: "terminal", confirmed: true });
		expect(drawn).toEqual(["Change the setting?"]);
		expect(sources).toEqual(["interactive"]);
	}, 30_000);

	it("keeps the web origin for a connection that names none: the client draws nothing and the confirmation closes", async () => {
		const { harness, port, run, drawn } = await clientSession();
		const turn = await run(port.connect({ sessionId: harness.session.sessionId }), "web");
		expect(turn).toEqual({ origin: "web", confirmed: false });
		expect(drawn).toEqual([]);
	}, 30_000);
});
