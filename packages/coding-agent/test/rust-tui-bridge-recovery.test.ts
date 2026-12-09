import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import type * as OpenTarget from "@octocodeai/octocode-common/open-target";
import type { TerminalClientFrame, TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sideQuestionsFor } from "../src/core/agent-session/side-questions.ts";
import type { FeatureSetup } from "../src/core/features/index.ts";
import { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { askDialog, type DialogPorts } from "../src/modes/rust-tui/dialog.ts";
import { type RustTuiOptions, type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { type TerminalClient, TransportClosedError } from "../src/modes/rust-tui/transport.ts";
import { setItemLinkHandler } from "../src/octocode/shared/item-ref.ts";
import { createPeer, helloFrame, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxChange, fauxReply } from "./rust-tui-bridge-runtime.ts";

// The system handler never runs here: each target it would open is recorded instead.
const systemOpened = vi.hoisted(() => [] as string[]);
vi.mock("@octocodeai/octocode-common/open-target", async (importOriginal) => ({
	...(await importOriginal<typeof OpenTarget>()),
	openTarget: async (target: string) => {
		systemOpened.push(target);
	},
}));

/**
 * What the bridge does when something goes wrong between it and the client: frames arriving back to back, a client that
 * lost a frame and asks for everything again, a host that fails while it starts, and a client that crashes.
 */

const cleanups: Array<() => unknown> = [];

beforeEach(() => {
	// A client that dies by a signal makes the host reset the line discipline; never the terminal running the tests.
	const own = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
	cleanups.push(() =>
		own ? Object.defineProperty(process.stdin, "isTTY", own) : Reflect.deleteProperty(process.stdin, "isTTY"),
	);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	systemOpened.length = 0;
});

/**
 * The scripted peer writes each line it is given with a write of its own, so the host may read two of them apart. This
 * copy also takes `{"__together": [frames]}` and writes those frames to fd 3 in one write: the host reads them in one
 * chunk, as it reads a client that flushed two frames at once.
 */
function batchingPeer(binary: string): string {
	const relayed = 'else host.write(line + "\\n");';
	const source = readFileSync(binary, "utf8");
	if (!source.includes(relayed)) throw new Error("The scripted peer no longer relays lines the way this test patches");
	const patched = `${binary}.batching.mjs`;
	writeFileSync(
		patched,
		source.replace(
			relayed,
			`else if ("__together" in message) host.write(message.__together.map((frame) => JSON.stringify(frame) + "\\n").join(""));\n\t\t${relayed}`,
		),
	);
	chmodSync(patched, 0o755);
	return patched;
}

/** Sends `frames` so the host reads them in one chunk (`batchingPeer`). */
function togetherTo(client: PeerClient, frames: readonly TerminalClientFrame[]): void {
	(Reflect.get(client, "socket") as Socket).write(`${JSON.stringify({ __together: frames })}\n`);
}

async function start(
	options: Partial<RustTuiOptions> = {},
	runtime: Parameters<typeof createBridgeRuntime>[0] = {},
	batching = false,
) {
	const peer = createPeer();
	cleanups.push(peer.close);
	if (batching) peer.binary = batchingPeer(peer.binary);
	const env = await createBridgeRuntime(runtime);
	cleanups.push(env.cleanup);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		binary: peer.binary,
		consoleLogFile: join(env.dir, "console.log"),
		...options,
	});
	const client = await peer.connected;
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
	});
	return { env, client, outcome };
}

/** A started bridge whose client has its first snapshot. */
async function started(...args: Parameters<typeof start>) {
	const run = await start(...args);
	run.client.send(helloFrame());
	await run.client.wait((frame) => frame.type === "snapshot");
	return run;
}

const submit = (client: PeerClient, text: string) => client.request({ type: "submit", text, intent: "send" });

/** A reply that does not come until its request is aborted. */
const neverReplies = (_context: unknown, options?: { signal?: AbortSignal }) =>
	new Promise<ReturnType<typeof fauxReply>>((resolve) =>
		options?.signal?.addEventListener("abort", () => resolve(fauxReply("stopped")), { once: true }),
	);

const notices = (client: PeerClient): string[] =>
	client.frames.flatMap((frame) =>
		frame.type === "ui.request" && frame.request.method === "notify"
			? [(frame.request as unknown as { message: string }).message]
			: [],
	);

type Response = Extract<TerminalHostFrame, { type: "response" }>;
const responseTo = (client: PeerClient, id: string) =>
	client.wait((frame) => frame.type === "response" && frame.id === id, 0) as Promise<Response>;

describe("the Rust terminal UI bridge under trouble", () => {
	it("starts one run for two lines the host reads in one chunk, and queues the second", async () => {
		const { env, client, outcome } = await started({}, {}, true);
		env.faux.setResponses([neverReplies, fauxReply("unexpected second run")]);

		togetherTo(client, [
			{ type: "submit", id: "line-1", text: "first line", intent: "send" },
			{ type: "submit", id: "line-2", text: "second line", intent: "send" },
		]);
		const [first, second] = await Promise.all([responseTo(client, "line-1"), responseTo(client, "line-2")]);

		expect(first).toMatchObject({ ok: true, data: { kind: "sent" } });
		expect(second).toMatchObject({ ok: true, data: { kind: "queued", mode: "steer" } });
		// Both lines are the session's, and the second joined the first one's run: no second request went out for it.
		await vi.waitFor(() =>
			expect(env.recorded.inputs.map((input) => input.text)).toEqual(["first line", "second line"]),
		);
		await vi.waitFor(() => expect(env.faux.getPendingResponseCount()).toBe(1));
		expect(env.runtime.session.isStreaming).toBe(true);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("steers the second of two lines sent in one write while a slow input handler holds the first", async () => {
		const { env, client, outcome } = await started(
			{},
			{
				feature: (api) => {
					// A slow start: the first line is not accepted until this handler returns.
					api.bus.on("input", async () => {
						await new Promise((resolve) => setTimeout(resolve, 50));
						return { action: "continue" as const };
					});
				},
			},
			true,
		);
		env.faux.setResponses([neverReplies, fauxReply("unexpected second run")]);

		togetherTo(client, [
			{ type: "submit", id: "slow-1", text: "first line", intent: "send" },
			{ type: "submit", id: "slow-2", text: "second line", intent: "send" },
		]);
		const [first, second] = await Promise.all([responseTo(client, "slow-1"), responseTo(client, "slow-2")]);

		expect(first).toMatchObject({ ok: true, data: { kind: "sent" } });
		expect(second).toMatchObject({ ok: true, data: { kind: "queued", mode: "steer" } });
		// The second line is steering for the first one's run, not a follow-up.
		expect(env.runtime.session.getSteeringMessages()).toEqual(["second line"]);
		expect(env.runtime.session.getFollowUpMessages()).toEqual([]);
		await vi.waitFor(() => expect(env.faux.getPendingResponseCount()).toBe(1));

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("opens a link shown only in a report, and none that only a refusal quoted back", async () => {
		const opened: string[] = [];
		setItemLinkHandler((ref) => opened.push(ref));
		cleanups.push(() => setItemLinkHandler(undefined));
		const link = "http://127.0.0.1:4555/item/B12";
		const { client, outcome } = await started(
			{},
			{
				feature: (api) =>
					api.commands.register("guide", { description: `Explained at ${link}`, handler: async () => {} }),
			},
		);
		// The usage report is the submit's own answer: no stream frame and no dialog carries the link.
		expect(await submit(client, "/help guide")).toMatchObject({
			data: { kind: "report", markdown: expect.stringContaining(link) },
		});
		expect(await client.request({ type: "open", target: link })).toMatchObject({ ok: true, data: {} });
		expect(opened).toEqual(["B12"]);

		// A target the client names itself comes back in the refusal of its request; that is not the host showing it.
		const asked = "http://127.0.0.1:4555/item/B99";
		expect(await client.request({ type: "asset.read", assetId: asked })).toMatchObject({
			ok: false,
			error: expect.stringContaining(asked),
		});
		expect(await client.request({ type: "open", target: asked })).toMatchObject({ ok: false });
		expect(opened).toEqual(["B12"]);
		expect(systemOpened).toEqual([]);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("sends every host frame and the open dialog again when the client asks for a resync", async () => {
		const { env, client, outcome } = await started();
		env.faux.setResponses([fauxChange(), fauxReply("done")]);
		expect(await submit(client, "change the setting")).toMatchObject({ data: { kind: "sent" } });
		const confirm = await client.uiRequest("confirm");

		// The client could not read a frame: it does not know which one, so it may have lost any of them.
		const since = client.frames.length;
		client.send({ type: "resync", reason: "a frame did not decode" });
		const again = await client.wait((frame) => frame.type === "ui.request" && frame.request.id === confirm.id, since);
		const resent = client.frames.slice(since, client.frames.indexOf(again) + 1);
		const types = resent.map((frame) => frame.type);
		for (const type of ["host.meta", "host.commands", "host.footer", "host.queue"])
			expect(types.indexOf(type as TerminalHostFrame["type"]), type).toBeGreaterThan(types.indexOf("snapshot"));
		expect(again).toMatchObject({ request: { method: "confirm", title: "Change the setting?" } });

		// The dialog asked again is the same dialog: its answer reaches the tool that waits for it.
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: confirm.id, confirmed: true } });
		await vi.waitFor(() => expect(env.recorded.changes).toEqual([{ origin: "terminal", confirmed: true }]));
		await env.runtime.session.waitForIdle();
		// An answered dialog is not asked a third time.
		const later = client.frames.length;
		client.send({ type: "resync", reason: "again" });
		await client.wait((frame) => frame.type === "host.queue", later);
		expect(
			client.frames.slice(later).some((frame) => frame.type === "ui.request" && frame.request.id === confirm.id),
		).toBe(false);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("stops the client, restores the terminal and starts the fallback when the features fail to bind", async () => {
		const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		cleanups.push(() =>
			stdoutTty
				? Object.defineProperty(process.stdout, "isTTY", stdoutTty)
				: Reflect.deleteProperty(process.stdout, "isTTY"),
		);
		const written: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			written.push(String(chunk));
			return true;
		});
		const { env, client, outcome } = await start({ initialMessage: "kept for the fallback", exitGraceMs: 2000 });
		vi.spyOn(env.runtime.session, "bindFeatures").mockRejectedValueOnce(new Error("a feature could not start"));
		client.send(helloFrame());

		expect(await outcome).toEqual({
			kind: "fallback",
			started: true,
			reason: "The Rust terminal UI did not start: a feature could not start",
			inputs: { initialMessage: "kept for the fallback" },
		});
		// The client was stopped by a signal and restored nothing: the host leaves its screen and modes.
		expect(written.join("")).toContain("\x1b[?1049l");
		// The runtime is the fallback's now: its binding starts the features.
		await env.runtime.session.bindFeatures({ mode: "tui" });
		expect(env.recorded.lifecycle.filter((entry) => entry.type === "session_start")).toHaveLength(1);
	}, 60_000);

	it("says what failed in the bridge before it hands a crashed client's session to the fallback", async () => {
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			stderr.push(String(chunk));
			return true;
		});
		const { client, outcome } = await started(
			{},
			{
				feature: (api: FeatureSetup) =>
					api.bus.on("session_start", (_event, ctx) => {
						ctx.ui.onClientEvent?.((event) => {
							if (event.type === "focus") throw new Error("the focus listener broke");
						});
					}),
			},
		);
		client.send({ type: "focus", focused: true });
		await vi.waitFor(() => expect(notices(client).join("\n")).toContain("the focus listener broke"));
		// While the client holds the screen nothing is written over it.
		expect(stderr.join("")).not.toContain("the focus listener broke");
		client.exit(3);

		expect(await outcome).toMatchObject({ kind: "fallback", started: true });
		expect(stderr.join("")).toContain("octocode: terminal bridge: the focus listener broke\n");
	}, 60_000);

	it("stops following a side question when the client goes", async () => {
		const { env, client, outcome } = await started();
		env.faux.setResponses([neverReplies]);
		expect(await submit(client, "/btw is it done?")).toMatchObject({ data: { kind: "report" } });

		// Who listens to the side-question service, counted from here on.
		const service = sideQuestionsFor(env.runtime.session);
		const subscribe = service.subscribe.bind(service);
		let listening = 0;
		// Listeners hear in the order they came: this one, first, sees who else still listens when the question ends.
		let listeningAtTheEnd: number | undefined;
		subscribe(() => {
			if (!service.snapshot().running) listeningAtTheEnd ??= listening;
		});
		vi.spyOn(service, "subscribe").mockImplementation((listener) => {
			listening++;
			const unsubscribe = subscribe(listener);
			return () => {
				listening--;
				return unsubscribe();
			};
		});
		expect(await submit(client, "/btw")).toMatchObject({ data: { kind: "report", title: "Side thread" } });
		expect(listening).toBe(1);

		client.exit(3);
		expect(await outcome).toMatchObject({ kind: "fallback" });
		// The question ends later, or was ended with the client's features: nobody was left to show its answer to.
		service.cancel();
		await vi.waitFor(() => expect(listeningAtTheEnd).toBeDefined());
		expect(listeningAtTheEnd).toBe(0);
	}, 60_000);

	it("reports a command whose completer fails as that feature's error, and still lists the command", async () => {
		const { client, outcome } = await started(
			{},
			{
				feature: (api) =>
					api.commands.register("broken", {
						description: "Completes badly",
						getArgumentCompletions: () => {
							throw new Error("the completer broke");
						},
						handler: async () => {},
					}),
			},
		);
		const commands = client.frames.findLast((frame) => frame.type === "host.commands");
		expect(commands?.type === "host.commands" && commands.commands.find((row) => row.name === "broken")).toMatchObject({
			argumentValues: [],
		});
		await vi.waitFor(() => expect(notices(client).join("\n")).toContain("the completer broke"));
		// The menu is built again to say which commands exist; the failure is said once however often that happens.
		expect(await submit(client, "/no-such-command")).toMatchObject({ data: { kind: "refused" } });
		expect(await submit(client, "/nor-this-one")).toMatchObject({ data: { kind: "refused" } });
		expect(notices(client).filter((message) => message.includes("the completer broke"))).toHaveLength(1);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);
});

/** A client nothing is spawned for, and the frames it was sent. */
function recordingClient(): { client: TerminalClient; sent: TerminalHostFrame[] } {
	const sent: TerminalHostFrame[] = [];
	const client: TerminalClient = {
		closed: false,
		signal: new AbortController().signal,
		send: async (frame) => {
			sent.push(frame);
		},
		frames: { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) },
		hello: Promise.resolve(helloFrame()),
		exited: Promise.resolve(0),
		kill: () => {},
	};
	return { client, sent };
}

describe("the bridge once it let its client go", () => {
	it("sends nothing more, even while the client's channel is still open", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const { client, sent } = recordingClient();
		const bridge = new Bridge(env.runtime, client, helloFrame());
		bridge.notice("while it runs");
		expect(sent).toHaveLength(1);

		bridge.close();
		bridge.notice("after it was let go");
		bridge.send(bridge.footer.frame());
		expect(sent).toHaveLength(1);
		expect(bridge.faults).toEqual([]);
	});
});

describe("a dialog the bridge asks", () => {
	const ports = (request: DialogPorts["request"]): DialogPorts => ({
		pending: new Map(),
		signal: new AbortController().signal,
		request,
		dismiss: () => {},
	});

	it("closes with its default when the client has gone, and fails when the request cannot be sent at all", async () => {
		const gone = ports(() => {
			throw new TransportClosedError();
		});
		await expect(askDialog(gone, { method: "confirm", title: "Go on?", message: "" }, () => true, false)).resolves.toBe(
			false,
		);
		expect(gone.pending.size).toBe(0);

		const broken = ports(() => {
			throw new TypeError("the request could not be serialized");
		});
		await expect(
			askDialog(broken, { method: "confirm", title: "Go on?", message: "" }, () => true, false),
		).rejects.toThrow("the request could not be serialized");
		// Nothing is left waiting for an answer that cannot come.
		expect(broken.pending.size).toBe(0);
	});
});
