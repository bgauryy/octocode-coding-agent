import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getApplicationPort } from "../src/core/application/index.ts";
import type { FeatureSetup } from "../src/core/features/index.ts";
import type { Skill } from "../src/core/skills.ts";
import { hostCommands } from "../src/modes/rust-tui/commands.ts";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxChange, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * The bridge end to end over the real fd-3 transport, with a scripted peer in place of the Rust binary and a real
 * runtime with a faux model: the handshake order, typed input with the terminal's authority, dialogs drawn from
 * `ui.request`, the slash table, the allowlists, the rebind after a new session, and the exit. Every host frame the
 * peer receives is checked against the contract.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(feature?: (api: FeatureSetup) => void, options: { verbose?: boolean; quietStartup?: true } = {}) {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime(feature ? { feature } : {});
	cleanups.push(env.cleanup);
	if (options.quietStartup) env.runtime.session.settingsManager.setQuietStartup(true);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		client: peer.client,
		...(options.verbose ? { verbose: true } : {}),
		consoleLogFile: join(env.dir, "console.log"),
		createFolderTrustAsker: (prompt) => async (cwd) => {
			const choice = await prompt({ path: cwd, parent: join(cwd, ".."), projectFiles: ["AGENTS.md"] });
			return choice === "folder" ? { ok: true } : { ok: false, message: `answered ${choice}` };
		},
	});
	const client = await peer.connected;
	return { env, client, outcome };
}

const ofType = <T extends TerminalHostFrame["type"]>(client: PeerClient, type: T) =>
	client.frames.filter((frame): frame is Extract<TerminalHostFrame, { type: T }> => frame.type === type);

interface Notice {
	message: string;
	notifyType?: string;
	owner?: string;
}

/** The notices the client was sent after frame `since`, in order. */
const noticesSince = (client: PeerClient, since: number): Notice[] =>
	client.frames
		.slice(since)
		.flatMap((frame) =>
			frame.type === "ui.request" && frame.request.method === "notify" ? [frame.request as unknown as Notice] : [],
		);

/** The first notice after frame `since` whose text contains `text`. */
const noticeWith = async (client: PeerClient, text: string, since: number): Promise<Notice> =>
	(
		(await client.wait(
			(frame) =>
				frame.type === "ui.request" &&
				frame.request.method === "notify" &&
				(frame.request as unknown as Notice).message.includes(text),
			since,
		)) as Extract<TerminalHostFrame, { type: "ui.request" }>
	).request as unknown as Notice;

/** Twenty-five values with descriptions: more than `/help` lists. */
const MANY = Array.from({ length: 25 }, (_, index) => ({
	value: `v${index + 1}`,
	label: `v${index + 1}`,
	description: `value ${index + 1}`,
}));

/**
 * A second provider whose model does not reason (never called: only selected), a command with many argument values,
 * and one that resumes a session file, as the native `/resume` does.
 */
const commandFeature = (api: FeatureSetup) => {
	api.providers.register("bridge-other", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "other-key",
		api: "openai-completions",
		models: [
			{
				id: "plain-1",
				name: "Plain One",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8000,
				maxTokens: 1000,
			},
		],
	});
	api.commands.register("many", {
		description: "Takes one of many values",
		getArgumentCompletions: (prefix) => MANY.filter((item) => item.value.startsWith(prefix)),
		handler: async () => {},
	});
	api.commands.register("go", {
		description: "Resumes a session file",
		handler: async (args, ctx) => {
			await ctx.switchSession(args.trim());
		},
	});
};

describe("the Rust terminal UI bridge", () => {
	it("greets, binds after hello, and serves the session with the terminal's authority", async () => {
		const { env, client, outcome } = await start();
		// Nothing is bound before the client said hello.
		expect(env.recorded.lifecycle).toEqual([]);
		client.send(helloFrame());
		const snapshot = await client.wait((frame) => frame.type === "snapshot");

		expect(client.frames.slice(0, 2).map((frame) => frame.type)).toEqual(["host.meta", "host.commands"]);
		expect(client.frames.indexOf(snapshot)).toBeGreaterThan(1);
		expect(env.recorded.lifecycle).toEqual([{ type: "session_start", runner: 1, reason: "startup" }]);
		const [meta] = ofType(client, "host.meta");
		expect(meta).toMatchObject({
			protocol: 2,
			sessionId: env.runtime.session.sessionId,
			theme: { appearance: "dark" },
		});
		// The client draws statuses in its footer, the working row and the terminal signal from the features.
		await client.wait(
			(frame) => frame.type === "host.footer" && frame.statuses.some((status) => status.key === "bridge-test"),
			0,
		);
		expect(ofType(client, "host.footer").at(-1)?.statuses).toContainEqual({
			key: "bridge-test",
			text: "ready",
			tone: "accent",
		});
		await client.uiRequest("setWorkingMessage");
		expect(ofType(client, "notify")).toEqual([{ type: "notify", sequence: "\u0007" }]);
		const commands = ofType(client, "host.commands")[0]?.commands ?? [];
		expect(commands.find((command) => command.name === "new")?.aliases).toEqual(["clear", "reset"]);
		expect(commands.some((command) => command.name === "clear")).toBe(false);
		expect(commands.find((command) => command.name === "pick")).toMatchObject({ source: "extension" });

		// While the client owns the screen, stray console and stderr output goes to the log.
		console.error("stray console line");
		process.stderr.write("stray stderr line\n");
		expect(readFileSync(join(env.dir, "console.log"), "utf8")).toMatch(/stray console line[\s\S]*stray stderr line/);

		// A typed prompt runs as the person at the terminal, and the tool's confirmation is the client's to answer.
		env.faux.setResponses([fauxChange(), fauxReply("done")]);
		expect(await client.request({ type: "submit", text: "change the setting", intent: "send" })).toMatchObject({
			ok: true,
			data: { kind: "sent" },
		});
		const confirm = await client.uiRequest("confirm");
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: confirm.id, confirmed: true } });
		await vi.waitFor(() => expect(env.recorded.changes).toEqual([{ origin: "terminal", confirmed: true }]));
		expect(env.recorded.inputs[0]).toMatchObject({
			source: "interactive",
			origin: "terminal",
			text: "change the setting",
		});
		await env.runtime.session.waitForIdle();

		// Built-ins run their slash-table row; none reaches the model.
		const before = env.recorded.inputs.length;
		expect(await client.request({ type: "submit", text: "/rename Bridge test", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "rename", message: "Session name set: Bridge test\n/resume  find it again later" },
		});
		await client.wait((frame) => frame.type === "host.meta" && frame.sessionName === "Bridge test", 0);
		expect(await client.request({ type: "submit", text: "/help compact", intent: "send" })).toMatchObject({
			data: { kind: "report", title: "/compact" },
		});
		expect(await client.request({ type: "submit", text: "/model", intent: "send" })).toMatchObject({
			data: { kind: "open", view: "model" },
		});
		// A form the host serves with the client's notices and dialogs: `/diff --editor` without files says its usage.
		const servedFrom = client.frames.length;
		expect(await client.request({ type: "submit", text: "/diff --editor", intent: "send" })).toMatchObject({
			ok: true,
			data: { kind: "ran", command: "diff" },
		});
		expect(await noticeWith(client, "Usage: /diff --editor", servedFrom)).toMatchObject({ notifyType: "warning" });
		// `/fork window` outside tmux is an error notice; `/fork` alone still opens the client's fork picker.
		const forkFrom = client.frames.length;
		expect(await client.request({ type: "submit", text: "/fork window", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "fork" },
		});
		expect(await noticeWith(client, "/fork", forkFrom)).toMatchObject({
			notifyType: expect.stringMatching(/error|warning/),
		});
		expect(await client.request({ type: "submit", text: "/fork", intent: "send" })).toMatchObject({
			data: { kind: "open", view: "fork" },
		});
		// A `/copy` kind and a `/links` scope run on the host; with no answer yet they say so instead of opening nothing.
		const copyFrom = client.frames.length;
		expect(await client.request({ type: "submit", text: "/copy code", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "copy" },
		});
		expect(await noticeWith(client, "No fenced code blocks in the last answer", copyFrom)).toMatchObject({
			notifyType: "warning",
		});
		expect(await client.request({ type: "submit", text: "/copy", intent: "send" })).toMatchObject({
			data: { kind: "copy" },
		});
		expect(await client.request({ type: "submit", text: "/links", intent: "send" })).toMatchObject({
			data: { kind: "open", view: "links" },
		});
		expect(await client.request({ type: "submit", text: "/links all", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "links" },
		});
		expect(await client.request({ type: "submit", text: "/frobnicate", intent: "send" })).toMatchObject({
			data: { kind: "refused", message: expect.stringContaining("Unknown command /frobnicate") },
		});
		expect(env.recorded.inputs.length).toBe(before);

		// A feature command opens the session picker; its rows are served by the request's id.
		expect(await client.request({ type: "submit", text: "/pick", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "pick" },
		});
		const picker = await client.uiRequest("pickSession");
		const listed = await client.request({ type: "sessions.list", picker: picker.id, scope: "current" });
		const rows = (listed.ok ? (listed.data as { sessions: Array<{ path: string; id: string }> }) : { sessions: [] })
			.sessions;
		const current = rows.find((row) => row.id === env.runtime.session.sessionId);
		expect(current).toBeDefined();
		client.send({
			type: "ui.response",
			response: { type: "extension_ui_response", id: picker.id, value: current?.path ?? "" },
		});
		await vi.waitFor(() => expect(env.recorded.picked).toEqual([current?.path]));

		// Shift+Tab reaches the features as a client event, under the terminal's origin.
		expect(await client.request({ type: "permission.cycle" })).toMatchObject({ ok: true, data: { changed: true } });

		// Moving into an untrusted folder asks the client, starting on `Not now`.
		const asked = env.runtime.folderAdmission.ask?.(join(env.dir, "elsewhere"));
		const trust = await client.uiRequest("trust");
		expect(trust).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ value: "folder" })]) });
		expect((trust as { rows: Array<{ value: string }> }).rows[0]?.value).toBe("not-now");
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: trust.id, value: "folder" } });
		expect(await asked).toEqual({ ok: true });

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toEqual({ kind: "exited", code: 0 });
	}, 60_000);

	it("refuses what is outside the allowlists and answers what is inside", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const sessionId = env.runtime.session.sessionId;

		// RPC `bash` would run as typed consent; `prompt` would arrive as `source: "rpc"`. Both are refused.
		for (const command of [
			{ type: "bash", command: "echo hi" },
			{ type: "prompt", message: "hi" },
			{ type: "get_messages" },
		])
			expect(await client.request({ type: "rpc", command } as never)).toMatchObject({ ok: false });
		expect(
			await client.request({ type: "app", command: { id: "x", sessionId, action: "prompt", text: "hi" } } as never),
		).toMatchObject({
			ok: false,
		});
		expect(await client.request({ type: "invoke", op: "reload", args: [] } as never)).toMatchObject({ ok: false });
		expect(await client.request({ type: "rpc", command: { type: "get_available_thinking_levels" } })).toMatchObject({
			ok: true,
		});
		expect(await client.request({ type: "invoke", op: "abortCompaction", args: [] })).toMatchObject({ ok: true });
		// Assets (the client reads the ones the session has; it uploads none), history, the settings catalog and the themes.
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
		const { session } = env.runtime;
		const uploaded = getApplicationPort(session).uploadAsset(
			{ mimeType: "image/png", data: png, name: "dot.png" },
			session.sessionId,
		);
		const assetId = uploaded.id;
		expect(await client.request({ type: "asset.upload", mimeType: "image/png", data: png } as never)).toMatchObject({
			ok: false,
		});
		expect(await client.request({ type: "asset.read", assetId })).toMatchObject({ ok: true, data: { data: png } });
		expect(await client.request({ type: "asset.read", assetId: "missing" })).toMatchObject({ ok: false });
		expect(await client.request({ type: "history", limit: 10 })).toMatchObject({ ok: true, data: { messages: [] } });
		const settings = await client.request({ type: "settings.list" });
		expect(settings.ok && (settings.data as { settings: unknown[] }).settings.length).toBeGreaterThan(0);
		expect(await client.request({ type: "themes.list" })).toMatchObject({ ok: true });
		// Focus and key activity have no response; a resync reopens the stream from a snapshot (the client dropped its
		// cursor, so a resume would not do).
		client.send({ type: "focus", focused: false });
		client.send({ type: "keypress-activity" });
		const since = client.frames.length;
		client.send({ type: "resync", reason: "test" });
		expect((await client.wait((frame) => frame.type === "resumed" || frame.type === "snapshot", since)).type).toBe(
			"snapshot",
		);
		// A link the host never sent does not open.
		expect(await client.request({ type: "open", target: "https://attacker.example/x" })).toMatchObject({ ok: false });
		expect(env.recorded.inputs).toEqual([]);
		expect(env.runtime.session.messages).toEqual([]);
		// Nothing above failed in the bridge itself.
		expect(
			ofType(client, "ui.request").filter(
				(frame) => frame.request.method === "notify" && frame.request.notifyType === "error",
			),
		).toEqual([]);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("rebinds to a new session: features, host frames and a fresh snapshot", async () => {
		const { env, client, outcome } = await start((api) => {
			api.bus.on("session_start", (event, ctx) => ctx.ui.notify(`features started: ${event.reason}`, "info"));
		});
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const first = env.runtime.session.sessionId;

		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/new", intent: "send" })).toMatchObject({
			data: {
				kind: "ran",
				command: "new",
				message: "New session started\n/resume  reopen an earlier session",
			},
		});
		const second = env.runtime.session.sessionId;
		expect(second).not.toBe(first);
		const meta = await client.wait((frame) => frame.type === "host.meta" && frame.sessionId === second, since);
		const commands = await client.wait((frame) => frame.type === "host.commands", since);
		const snapshot = await client.wait(
			(frame) => frame.type === "snapshot" && frame.cursor.sessionId === second,
			since,
		);
		expect(client.frames.indexOf(meta)).toBeLessThan(client.frames.indexOf(snapshot));
		expect(client.frames.indexOf(commands)).toBeLessThan(client.frames.indexOf(snapshot));
		expect((meta as { startup?: { reason: string } }).startup?.reason).toBe("new");
		// The client drops the old session's footer and notices at the first frame naming the new one, so the name comes
		// before what the new session's features say, and the footer is sent again after the snapshot.
		const notice = await client.wait(
			(frame) =>
				frame.type === "ui.request" &&
				frame.request.method === "notify" &&
				frame.request.message === "features started: new",
			since,
		);
		expect(client.frames.indexOf(meta)).toBeLessThan(client.frames.indexOf(notice));
		expect(client.frames.indexOf(notice)).toBeLessThan(client.frames.indexOf(snapshot));
		await client.wait((frame) => frame.type === "host.footer", client.frames.indexOf(snapshot));
		expect(
			env.recorded.lifecycle.filter((entry) => entry.type === "session_start").map((entry) => entry.runner),
		).toEqual([1, 2]);
		// The queue view follows the new session's queues.
		expect(await client.wait((frame) => frame.type === "host.queue", client.frames.indexOf(snapshot))).toMatchObject({
			items: [],
			compacting: false,
		});

		// Typed input goes to the new session, on the new connection.
		env.faux.setResponses([fauxReply("hello again")]);
		expect(await client.request({ type: "submit", text: "on the new session", intent: "send" })).toMatchObject({
			data: { kind: "sent" },
		});
		await vi.waitFor(() =>
			expect(env.runtime.session.messages.some((message) => message.role === "assistant")).toBe(true),
		);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);
});

describe("the bridge's answers to typed commands", () => {
	it("runs /model, /effort and the cycle keys as the host does, each status replacing the last", async () => {
		const { env, client, outcome } = await start(commandFeature);
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const faux = env.runtime.session.model;
		const fauxRef = `${faux?.provider}/${faux?.id}`;
		const submit = (text: string) => client.request({ type: "submit", text, intent: "send" });

		// A short id selects the model it names; the answer is a status, which the next status replaces.
		let since = client.frames.length;
		expect(await submit("/model plain-1")).toMatchObject({ data: { kind: "ran", command: "model" } });
		expect(env.runtime.session.model?.id).toBe("plain-1");
		expect(noticesSince(client, since)).toContainEqual(
			expect.objectContaining({ message: "Model: plain-1", notifyType: "info", owner: "status" }),
		);
		// The thinking levels follow the model: `host.commands` goes again with this model's.
		const effortValues = (frame: TerminalHostFrame) =>
			frame.type === "host.commands"
				? frame.commands.find((command) => command.name === "effort")?.argumentValues
				: undefined;
		const before = ofType(client, "host.commands")[0]?.commands.find(
			(command) => command.name === "effort",
		)?.argumentValues;
		const resent = await client.wait((frame) => frame.type === "host.commands", since);
		expect(effortValues(resent)).not.toEqual(before);

		// A level a model without reasoning cannot take is a warning that says so, not a status.
		since = client.frames.length;
		expect(await submit("/effort high")).toMatchObject({ data: { kind: "ran", command: "effort" } });
		expect(noticesSince(client, since)).toMatchObject([
			{ notifyType: "warning", message: expect.stringContaining("Plain One has no reasoning effort to set") },
		]);

		// The thinking key on a model without reasoning says so; the model key moves to another model and names it.
		since = client.frames.length;
		expect(await client.request({ type: "rpc", command: { type: "cycle_thinking_level" } })).toMatchObject({
			ok: true,
		});
		expect(noticesSince(client, since)).toMatchObject([
			{ owner: "status", message: "Current model does not support thinking" },
		]);
		since = client.frames.length;
		expect(await client.request({ type: "invoke", op: "cycleModel", args: ["forward"] })).toMatchObject({ ok: true });
		const next = env.runtime.session.model;
		expect(next?.id).not.toBe("plain-1");
		expect(noticesSince(client, since)).toMatchObject([
			{ owner: "status", message: expect.stringMatching(new RegExp(`^Switched to ${next?.name || next?.id}`)) },
		]);
		since = client.frames.length;
		await submit(`/model ${faux?.id}`);
		expect(noticesSince(client, since)).toContainEqual(
			expect.objectContaining({ message: `Model: ${faux?.id}`, owner: "status" }),
		);

		// A level this model offers, then one it does not: the second names the levels it takes.
		since = client.frames.length;
		await submit("/effort high");
		await submit("/effort sideways");
		expect(noticesSince(client, since)).toMatchObject([
			{ owner: "status", message: expect.stringMatching(/^Thinking level: high/) },
			{ notifyType: "warning", message: expect.stringContaining('Unknown thinking level "sideways"') },
		]);
		expect(env.runtime.session.thinkingLevel).toBe("high");

		// A term nothing matches opens the picker searching it; an id its provider does not list asks first.
		expect(await submit("/model nothing-like-this")).toMatchObject({
			data: { kind: "open", view: "model", query: "nothing-like-this" },
		});
		const unlisted = submit(`/model ${faux?.provider}/not-listed-model`);
		const confirm = await client.uiRequest("confirm");
		expect(confirm).toMatchObject({ title: "Unknown model id" });
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: confirm.id, confirmed: false } });
		expect(await unlisted).toMatchObject({ data: { kind: "ran", command: "model" } });
		expect(env.runtime.session.model?.id).toBe(faux?.id);

		// Every argument value the Node menu completes: models, the model's levels and a feature's own values.
		const commands = ofType(client, "host.commands").at(-1)?.commands ?? [];
		expect(commands.find((command) => command.name === "model")?.argumentValues).toEqual(
			expect.arrayContaining([fauxRef, "bridge-other/plain-1"]),
		);
		expect(commands.find((command) => command.name === "effort")?.argumentValues).toContain("high");
		expect(commands.find((command) => command.name === "many")?.argumentValues).toEqual(MANY.map((item) => item.value));

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("answers /help, /status and /new with what the host shows", async () => {
		const { env, client, outcome } = await start(commandFeature);
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const submit = (text: string) => client.request({ type: "submit", text, intent: "send" });

		// `/help <name>`: each value with its description, twenty of them, then how to reach the rest.
		const help = await submit("/help many");
		const markdown = help.ok ? (help.data as { markdown: string }).markdown : "";
		expect(markdown).toContain("- `v1` · value 1");
		expect(markdown).toContain("- `v20` · value 20");
		expect(markdown).not.toContain("`v21`");
		expect(markdown).toContain("- 5 more: type `/many `");
		const model = env.runtime.session.model;
		expect(JSON.stringify(await submit("/help model"))).toContain(`${model?.provider}/${model?.id}`);

		// `/status` without the native features: the session's statistics, then the footer statuses in full.
		let since = client.frames.length;
		expect(await submit("/status")).toMatchObject({ data: { kind: "ran", command: "status" } });
		const live = await noticeWith(client, "Live status", since);
		expect(live.message.split("\n")).toEqual(["Live status", "bridge-test: ready"]);
		expect(noticesSince(client, since).length).toBe(2);

		// `/new` on a session with no message drops the name typed for it, and says so.
		since = client.frames.length;
		expect(await submit("/new kept-name")).toMatchObject({
			data: {
				kind: "ran",
				command: "new",
				message:
					'New session started · the previous one had no messages, so "kept-name" was not saved\n/resume  reopen an earlier session',
			},
		});

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("puts a prompt Esc stopped before it reached the model back in the editor", async () => {
		const gate = Promise.withResolvers<void>();
		const { env, client, outcome } = await start((api) => {
			// Every prompt waits here, before it reaches the transcript, until the test lets it go.
			api.bus.on("user_input", async () => {
				await gate.promise;
				return {};
			});
		});
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "a prompt that never went", intent: "send" })).toMatchObject({
			data: { kind: "sent" },
		});
		const started = await client.wait(
			(frame) => frame.type === "event" && JSON.stringify(frame).includes('"run.started"'),
			since,
		);
		const runId = /"runId":"([^"]+)"/.exec(JSON.stringify(started))?.[1] ?? "";
		const sessionId = env.runtime.session.sessionId;
		const aborted = client.wait((frame) => frame.type === "response" && frame.id === "esc-1", since);
		client.send({ type: "app", id: "esc-1", command: { id: "esc-1", sessionId, action: "abort", runId } });
		expect(await aborted).toMatchObject({ ok: true });
		gate.resolve();
		const restored = await client.wait(
			(frame) => frame.type === "ui.request" && frame.request.method === "set_editor_text",
			since,
		);
		expect(restored).toMatchObject({ request: { text: "a prompt that never went", prepend: true } });
		expect(await noticeWith(client, "Cancelled before it reached the model", since)).toMatchObject({
			notifyType: "warning",
		});
		expect(env.runtime.session.messages.filter((message) => message.role === "user")).toEqual([]);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("shows the startup header under --verbose whatever quietStartup says", async () => {
		const quietStartupOf = async (verbose: boolean) => {
			const { client, outcome } = await start(undefined, { verbose, quietStartup: true });
			client.send(helloFrame());
			await client.wait((frame) => frame.type === "snapshot");
			const sent = ofType(client, "host.meta").map((frame) => frame.settings.quietStartup);
			client.exit(0);
			await outcome;
			return [...new Set(sent)];
		};
		expect(await quietStartupOf(false)).toEqual([true]);
		expect(await quietStartupOf(true)).toEqual([false]);
	}, 60_000);

	it("gives back a prompt Esc stopped while it still prepared, before the run had an id", async () => {
		const gate = Promise.withResolvers<void>();
		const preparing = Promise.withResolvers<void>();
		const { env, client, outcome } = await start((api) => {
			// The prompt waits in `before_agent_start`, before any run id reaches the client.
			api.bus.on("before_agent_start", async () => {
				preparing.resolve();
				await gate.promise;
				return undefined;
			});
		});
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const since = client.frames.length;
		// The prompt is answered once its run has started, which it cannot before the handler returns.
		const sent = client.request({ type: "submit", text: "still preparing", intent: "send" });
		await preparing.promise;
		// The prompt goes on once the stop has reached the session, as an Esc during a slow handler would.
		const session = env.runtime.session;
		const stopActiveWork = session.stopActiveWork.bind(session);
		vi.spyOn(session, "stopActiveWork").mockImplementation(() => {
			const stopping = stopActiveWork();
			gate.resolve();
			return stopping;
		});
		// What the client sends for Esc while its session works and no run id has come (`store.rs` `interrupt`).
		const stopped = client.wait((frame) => frame.type === "response" && frame.id === "esc-prep", since);
		client.send({ type: "invoke", id: "esc-prep", op: "stopActiveWork", args: [] });
		expect(await stopped).toMatchObject({ ok: true, data: { withdrawn: [] } });
		await sent;
		const restored = await client.wait(
			(frame) => frame.type === "ui.request" && frame.request.method === "set_editor_text",
			since,
		);
		expect(restored).toMatchObject({ request: { text: "still preparing", prepend: true } });
		expect(await noticeWith(client, "Cancelled before it reached the model", since)).toMatchObject({
			notifyType: "warning",
		});
		expect(env.runtime.session.messages.filter((message) => message.role === "user")).toEqual([]);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("never puts back a prompt that started no run when Esc stops a later run", async () => {
		let release = () => {};
		const { env, client, outcome } = await start((api) => {
			// An input handler takes this prompt: no run starts for it.
			api.bus.on("input", async (event) =>
				event.text === "taken by a feature" ? { action: "handled" as const } : { action: "continue" as const },
			);
			// A run of the feature's own, with no user message in it.
			api.commands.register("nudge", {
				description: "Starts a turn from a custom message",
				handler: async () => {
					void Promise.resolve(
						api.session.sendMessage({ customType: "nudge", content: "nudged", display: true }, { triggerTurn: true }),
					).catch(() => undefined);
				},
			});
		});
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const since = client.frames.length;
		const taken = await client.request({ type: "submit", text: "taken by a feature", intent: "send" });
		expect(taken).toMatchObject({ data: { kind: "sent" } });
		// The handler took it: no run, so the prompt is settled once the session is idle.
		await env.runtime.session.waitForIdle();
		await new Promise((resolve) => setTimeout(resolve, 20));

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		env.faux.setResponses([() => gate.then(() => fauxReply("too late"))]);
		const sinceNudge = client.frames.length;
		await client.request({ type: "submit", text: "/nudge", intent: "send" });
		const started = await client.wait(
			(frame) => frame.type === "event" && JSON.stringify(frame).includes('"run.started"'),
			sinceNudge,
		);
		const runId = /"runId":"([^"]+)"/.exec(JSON.stringify(started))?.[1] ?? "";
		const sessionId = env.runtime.session.sessionId;
		const aborted = client.wait((frame) => frame.type === "response" && frame.id === "esc-2", sinceNudge);
		client.send({ type: "app", id: "esc-2", command: { id: "esc-2", sessionId, action: "abort", runId } });
		expect(await aborted).toMatchObject({ ok: true });
		release();
		await client.wait((frame) => frame.type === "event" && JSON.stringify(frame).includes('"run.settled"'), sinceNudge);
		await env.runtime.session.waitForIdle();

		expect(
			client.frames
				.slice(since)
				.some((frame) => frame.type === "ui.request" && frame.request.method === "set_editor_text"),
		).toBe(false);
		expect(noticesSince(client, since).some((notice) => notice.message.includes("Cancelled before"))).toBe(false);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("says which session it resumed, after that session's snapshot, and refuses the open one", async () => {
		const { env, client, outcome } = await start(commandFeature);
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		env.faux.setResponses([fauxReply("first answer")]);
		await client.request({ type: "submit", text: "the first session's question", intent: "send" });
		await vi.waitFor(() =>
			expect(env.runtime.session.messages.some((message) => message.role === "assistant")).toBe(true),
		);
		await env.runtime.session.waitForIdle();
		const first = env.runtime.session.sessionManager.getSessionFile() ?? "";
		const firstId = env.runtime.session.sessionId;

		let since = client.frames.length;
		expect(await client.request({ type: "submit", text: `/go ${first}`, intent: "send" })).toMatchObject({ ok: true });
		expect(await noticeWith(client, "That is the current session.", since)).toMatchObject({ owner: "status" });

		await client.request({ type: "submit", text: "/new", intent: "send" });
		since = client.frames.length;
		await client.request({ type: "submit", text: `/go ${first}`, intent: "send" });
		const resumed = await noticeWith(client, "Resumed ", since);
		expect(resumed).toMatchObject({ owner: "status" });
		const messages = env.runtime.session.sessionManager.getEntries().filter((entry) => entry.type === "message").length;
		expect(resumed.message).toMatch(
			new RegExp(`^Resumed ${firstId.slice(0, 8)} · ${messages} messages · last active `),
		);
		const snapshot = client.frames.findIndex(
			(frame, index) => index >= since && frame.type === "snapshot" && frame.cursor.sessionId === firstId,
		);
		expect(snapshot).toBeGreaterThan(-1);
		expect(
			client.frames.findIndex(
				(frame) => frame.type === "ui.request" && (frame.request as unknown as Notice).message === resumed.message,
			),
		).toBeGreaterThan(snapshot);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("completes /model from the models listed after the catalog refresh a term started", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const runtime = env.runtime.session.modelRuntime;
		const [listed] = runtime.getAvailableSnapshot();
		expect(listed).toBeDefined();
		const late = { ...listed, id: "late-arrival", name: "Late Arrival" } as NonNullable<typeof listed>;
		// What the refresh found: from now on the listing has one more model.
		const spy = vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValue([...runtime.getAvailableSnapshot(), late]);
		cleanups.push(() => spy.mockRestore());

		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/model nothing-like-this", intent: "send" })).toMatchObject({
			data: { kind: "open", view: "model", query: "nothing-like-this" },
		});
		const resent = await client.wait((frame) => frame.type === "host.commands", since);
		const values =
			resent.type === "host.commands"
				? resent.commands.find((command) => command.name === "model")?.argumentValues
				: undefined;
		expect(values).toContain(`${late.provider}/late-arrival`);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("keeps the menu and the slash commands when one feature's completer throws", async () => {
		const { client, outcome } = await start((api) => {
			api.commands.register("broken", {
				description: "Its completer fails",
				getArgumentCompletions: () => {
					throw new Error("completer failed");
				},
				handler: async () => {},
			});
		});
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const commands = ofType(client, "host.commands")[0]?.commands ?? [];
		// Only that command loses its values, as in the Node menu, where a completer runs for its own command only.
		expect(commands.find((command) => command.name === "broken")).toMatchObject({ argumentValues: [] });
		expect(commands.find((command) => command.name === "pick")).toMatchObject({ source: "extension" });
		expect(await client.request({ type: "submit", text: "/rename still works", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "rename" },
		});

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toEqual({ kind: "exited", code: 0 });
	}, 60_000);

	it("lists the words that point to each skill on its row", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const skill = {
			name: "octocode-debugging",
			description: "Finds why a program fails",
			filePath: join(env.dir, "SKILL.md"),
			baseDir: env.dir,
			sourceInfo: { path: join(env.dir, "SKILL.md"), source: "local", scope: "user", origin: "top-level" },
			disableModelInvocation: false,
			triggers: ["crash", "two words", "hang"],
		} as unknown as Skill;
		vi.spyOn(env.runtime.session.resourceLoader, "getSkills").mockReturnValue({ skills: [skill], diagnostics: [] });
		const row = hostCommands(env.runtime.session).commands.find((command) => command.source === "skill");
		// The name's parts and the plain-word triggers; a trigger with a space points nowhere.
		expect(row?.triggers).toEqual(["octocode", "debugging", "crash", "hang"]);
	});

	it("refuses bare ! or !! on first Enter so shell-mode typos do not prompt the model", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");

		const firstBang = await client.request({ type: "submit", text: "!", intent: "send" });
		expect(firstBang).toMatchObject({
			ok: true,
			data: { kind: "refused", message: expect.stringContaining("No shell command after !.") },
		});
		const firstDoubleBang = await client.request({ type: "submit", text: "!!   ", intent: "send" });
		expect(firstDoubleBang).toMatchObject({
			ok: true,
			data: { kind: "refused", message: expect.stringContaining("No shell command after !!.") },
		});
		expect(env.recorded.inputs).toEqual([]);

		client.exit(0);
		await outcome;
	}, 60_000);
});
