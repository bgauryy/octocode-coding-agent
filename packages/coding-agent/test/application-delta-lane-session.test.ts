import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { getApplicationPort } from "../src/core/application/index.ts";
import { type FeatureSetup, sampled } from "../src/core/features/index.ts";
import { registerRepeatedProseGuard } from "../src/octocode/repeated-prose.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const PIECE = 16;
// Every sentence differs: the repeated-prose guard bound below stops a reply that repeats one.
const body = Array.from({ length: 180 }, (_, at) => `The quick brown fox jumps over lazy dog ${at}. `).join("");

/** One streamed reply through the real session, Rust runtime and a connected view, with the given features bound. */
async function streamed(feature: (api: FeatureSetup, updates: { count: number }) => void) {
	const updates = { count: 0 };
	const env = await createBridgeRuntime({
		pace: { tokensPerSecond: 0, tokenSize: PIECE / 4 },
		feature: (api) => feature(api, updates),
	});
	cleanups.push(env.cleanup);
	const session = env.runtime.session;
	const connection = getApplicationPort(session).connect({ sessionId: session.sessionId, origin: "terminal" });
	let frames = 0;
	const reading = (async () => {
		for await (const _frame of connection) frames++;
	})();
	const wants: boolean[] = [];
	session.subscribe(
		(event) => {
			if (event.type === "message_start" && event.message.role === "assistant") wants.push(session.wantsDeltas());
		},
		{ deltas: false },
	);
	env.faux.setResponses([fauxReply("warm up")]);
	await session.prompt("warm up");
	await session.waitForIdle();
	updates.count = 0;
	const before = frames;
	env.faux.setResponses([fauxReply(body)]);
	await session.prompt("go");
	await session.waitForIdle();
	connection.close?.();
	void reading.catch(() => undefined);
	const last = session.messages.at(-1) as AssistantMessage;
	return {
		wants: wants.at(-1),
		updates: updates.count,
		frames: frames - before,
		last,
		deltas: Math.ceil(body.length / PIECE),
	};
}

describe("the delta lane in a session with its own features bound", () => {
	it("is active when every feature handler of message_update is sampled, and the reply still arrives whole", async () => {
		const run = await streamed((api, updates) => {
			registerRepeatedProseGuard(api);
			api.bus.on(
				"message_update",
				sampled(() => void updates.count++),
			);
		});
		expect(run.wants).toBe(false);
		expect(run.last.content).toEqual([{ type: "text", text: body }]);
		// Only the sampled crossings reach the handlers: the first delta and one per 250 ms.
		expect(run.updates).toBeGreaterThan(0);
		expect(run.updates).toBeLessThan(run.deltas / 10);
		expect(run.frames).toBeLessThan(run.deltas / 2);
	});

	it("stays off while a handler reads every delta, which then hears every one", async () => {
		const run = await streamed((api, updates) => {
			api.bus.on("message_update", () => void updates.count++);
		});
		expect(run.wants).toBe(true);
		expect(run.last.content).toEqual([{ type: "text", text: body }]);
		expect(run.updates).toBeGreaterThanOrEqual(run.deltas);
	});
});
