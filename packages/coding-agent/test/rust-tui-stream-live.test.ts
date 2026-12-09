import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The text a `message.delta` frame adds to the assistant's message. */
const added = (frame: TerminalHostFrame): string =>
	frame.type === "event" && frame.event.type === "message.delta" ? frame.event.delta : "";

describe("assistant text reaches the client as the model writes it", () => {
	it("sends about fifty deltas 20 ms apart as about fifty frames, each soon after its text", async () => {
		const peer = createPeer();
		cleanups.push(peer.close);
		// One token (4 characters) every 20 ms.
		const env = await createBridgeRuntime({ pace: { tokensPerSecond: 50, tokenSize: 1 } });
		cleanups.push(env.cleanup);
		const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
			binary: peer.binary,
			createFolderTrustAsker: () => async () => ({ ok: true }),
		});
		const client = await peer.connected;
		cleanups.push(async () => {
			client.die("SIGKILL");
			await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
		});
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const words = Array.from({ length: 50 }, (_, index) => `w${String(index).padStart(2, "0")} `).join("");
		env.faux.setResponses([fauxReply(words)]);
		const since = client.frames.length;
		const submitted = performance.now();
		await client.request({ type: "submit", text: "go", intent: "send" });
		await env.runtime.session.waitForIdle();
		const streamed = () => client.frames.slice(since).map(added).join("");
		await vi.waitFor(() => expect(streamed()).toBe(words));
		const deltas = client.frames
			.map((frame, index) => ({ text: added(frame), at: client.arrivals[index] - submitted, index }))
			.filter((delta) => delta.index >= since && delta.text !== "");
		const span = deltas.at(-1)!.at - deltas[0].at;
		// The stream lasts about a second: the text arrives spread over it, not at the end in a few chunks.
		expect(deltas.length).toBeGreaterThanOrEqual(25);
		expect(span).toBeGreaterThan(700);
		expect(deltas.map((delta) => delta.text).join("")).toBe(words);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);
});
