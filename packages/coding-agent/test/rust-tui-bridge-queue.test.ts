import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame, lastQueue } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * The queue list's `s` key over the real fd-3 transport: the client's `setQueuedInputMode` invoke switches a
 * message the session holds between next turn and after run, as the Node queue list does (`toggleQueueItemMode`).
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Holds the next model request until the run is aborted; the returned function tells whether it has started. */
function holdFirstRequest(env: Awaited<ReturnType<typeof createBridgeRuntime>>): () => boolean {
	let started = false;
	env.faux.setResponses([
		(_context, options) =>
			new Promise((resolve) => {
				started = true;
				options?.signal?.addEventListener("abort", () => resolve(fauxReply("stopped")), { once: true });
			}),
	]);
	return () => started;
}

async function start() {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime();
	cleanups.push(env.cleanup);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		client: peer.client,
		consoleLogFile: join(env.dir, "console.log"),
		createFolderTrustAsker: () => async () => ({ ok: true }),
	});
	const client = await peer.connected;
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
	});
	return { env, client, outcome };
}

describe("the queue list's mode switch on the session's messages", () => {
	it("moves a message to the other kind, last among it, and answers false once it is gone", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const requested = holdFirstRequest(env);
		await client.request({ type: "submit", text: "start a run", intent: "send" });
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(true));
		// Messages queue behind a request in flight; one sent while the run is still starting joins that request.
		await vi.waitFor(() => expect(requested()).toBe(true));
		await client.request({ type: "submit", text: "first", intent: "send" });
		await client.request({ type: "submit", text: "second", intent: "followUp" });
		await client.request({ type: "submit", text: "third", intent: "followUp" });

		await vi.waitFor(() => expect(lastQueue(client)?.items).toHaveLength(3));
		const items = lastQueue(client)?.items ?? [];
		expect(items.map(({ text, mode }) => `${mode}:${text}`)).toEqual([
			"steer:first",
			"followUp:second",
			"followUp:third",
		]);
		const first = items[0];

		expect(
			await client.request({ type: "invoke", op: "setQueuedInputMode", args: [first?.id ?? "", "followUp"] }),
		).toMatchObject({ ok: true, data: true });
		await vi.waitFor(() =>
			expect(lastQueue(client)).toMatchObject({ steering: [], followUp: ["second", "third", "first"] }),
		);
		expect(
			await client.request({ type: "invoke", op: "setQueuedInputMode", args: [first?.id ?? "", "steer"] }),
		).toMatchObject({ ok: true, data: true });
		await vi.waitFor(() =>
			expect(lastQueue(client)).toMatchObject({ steering: ["first"], followUp: ["second", "third"] }),
		);

		await client.request({ type: "rpc", command: { type: "remove_queued", queueId: first?.id ?? "" } });
		expect(
			await client.request({ type: "invoke", op: "setQueuedInputMode", args: [first?.id ?? "", "followUp"] }),
		).toMatchObject({ ok: true, data: false });

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);
});

/**
 * Esc during a run with queued messages: the client sends `clear_queue` and the Stop back to back and restores the
 * editor from their answers, so between them they must carry every queued text whole, whichever reaches the session
 * first.
 */
describe("Esc with queued messages", () => {
	it("gives back every queued and held text whole in the answers to clear_queue and the Stop", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		const snapshot = await client.wait((frame) => frame.type === "snapshot");
		const sessionId = (snapshot as Extract<TerminalHostFrame, { type: "snapshot" }>).cursor.sessionId;
		const requested = holdFirstRequest(env);
		await client.request({ type: "submit", text: "start a run", intent: "send" });
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(true));
		// Messages queue behind a request in flight; one sent while the run is still starting joins that request.
		await vi.waitFor(() => expect(requested()).toBe(true));
		const started = await client.wait((frame) => frame.type === "event" && frame.event.type === "run.started", 0);
		const runId = (started as { event: { runId: string } }).event.runId;

		const long = "long ".repeat(400).trim();
		const steering = [...Array.from({ length: 8 }, (_, index) => `steer ${index + 1}`), long];
		const followUp = Array.from({ length: 3 }, (_, index) => `follow ${index + 1}`);
		for (const text of steering) await client.request({ type: "submit", text, intent: "send" });
		for (const text of followUp) await client.request({ type: "submit", text, intent: "followUp" });
		// The live previews are shortened: they cannot be what the editor gets back.
		await vi.waitFor(() => expect(lastQueue(client)).toMatchObject({ steering, followUp }));

		const cleared = client.request({ type: "rpc", command: { type: "clear_queue" } });
		client.send({ type: "app", id: "esc-1", command: { id: "esc-1", sessionId, action: "abort", runId } });
		const stopped = await client.wait((frame) => frame.type === "response" && frame.id === "esc-1");
		const queues = (await cleared) as { data: { steering: string[]; followUp: string[] } };
		const withdrawn = (stopped as { data?: { withdrawn?: string[] } }).data?.withdrawn ?? [];
		expect([...queues.data.steering, ...queues.data.followUp, ...withdrawn]).toEqual([...steering, ...followUp]);
		expect(lastQueue(client)).toMatchObject({ steering: [], followUp: [], held: [] });

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("answers the Stop with the withdrawn texts when it overtakes clear_queue", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const requested = holdFirstRequest(env);
		await client.request({ type: "submit", text: "start a run", intent: "send" });
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(true));
		// Messages queue behind a request in flight; one sent while the run is still starting joins that request.
		await vi.waitFor(() => expect(requested()).toBe(true));
		await client.request({ type: "submit", text: "steer one", intent: "send" });
		await client.request({ type: "submit", text: "follow one", intent: "followUp" });
		await vi.waitFor(() =>
			expect(lastQueue(client)).toMatchObject({ steering: ["steer one"], followUp: ["follow one"] }),
		);

		// What the client sends for Esc: clear_queue, then the Stop at once. The Stop takes no turn and reaches the
		// session first, so its answer must carry the texts, and clear_queue finds nothing left.
		const cleared = client.request({ type: "rpc", command: { type: "clear_queue" } });
		const stopped = await client.request({ type: "invoke", op: "stopActiveWork", args: [] });
		const queues = (await cleared) as { data: { steering: string[]; followUp: string[] } };
		expect(stopped).toMatchObject({ ok: true, data: { withdrawn: expect.any(Array) } });
		const withdrawn = (stopped as { data: { withdrawn: string[] } }).data.withdrawn;
		expect([...queues.data.steering, ...queues.data.followUp, ...withdrawn].sort()).toEqual([
			"follow one",
			"steer one",
		]);
		expect(env.runtime.session.getSteeringMessages()).toEqual([]);
		expect(env.runtime.session.getFollowUpMessages()).toEqual([]);
		expect(lastQueue(client)).toMatchObject({ steering: [], followUp: [], held: [] });

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);
});

it("admits terminal lines to the session queue during a manual compact and returns them on Stop", async () => {
	const { env, client, outcome } = await start();
	client.send(helloFrame());
	await client.wait((frame) => frame.type === "snapshot");
	const session = env.runtime.session;
	const settings = session.settingsManager.getCompactionSettings(session.model);
	vi.spyOn(session.settingsManager, "getCompactionSettings").mockReturnValue({ ...settings, keepRecentTokens: 1 });
	session.sessionManager.appendMessage({ role: "user", content: "old turn", timestamp: Date.now() });
	session.sessionManager.appendMessage(fauxReply("old response"));
	session.agent.state.messages = session.sessionManager.buildSessionContext().messages;
	const requested = holdFirstRequest(env);
	const compact = session.compact().then(
		() => false,
		() => true,
	);
	await vi.waitFor(() => expect(requested()).toBe(true));
	await client.request({ type: "submit", text: "pending correction", intent: "followUp" });
	expect(session.getQueuedInputs()).toMatchObject([
		{ text: "pending correction", mode: "followUp", source: "interactive" },
	]);
	expect(session.clearQueue()).toEqual({ steering: [], followUp: ["pending correction"] });
	await session.abort();
	expect(await compact).toBe(true);
	expect(session.getQueuedInputs()).toEqual([]);
	client.exit(0);
	expect(await outcome).toMatchObject({ kind: "exited" });
}, 60000);
