import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

/**
 * Sign-in, `/providers`, `/logout`, `/models`, `/model --set-default`, `/share`, `/bug` and `/debug` end to end over the
 * real transport: the host runs the Node flows and the client (a scripted peer) answers the dialogs they ask.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(options: { noModel?: boolean } = {}) {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime();
	cleanups.push(env.cleanup);
	const previous = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = env.dir;
	cleanups.push(() => {
		if (previous === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previous;
	});
	if (options.noModel) Object.defineProperty(env.runtime.session, "model", { get: () => undefined });
	void runRustTuiMode(env.runtime, { client: peer.client, consoleLogFile: join(env.dir, "console.log") });
	const client = await peer.connected;
	client.send(helloFrame());
	await client.wait((frame) => frame.type === "snapshot");
	return { env, client };
}

type UiRequest = Extract<TerminalHostFrame, { type: "ui.request" }>["request"];

const answer = (client: PeerClient, request: UiRequest, response: Record<string, unknown>) =>
	client.send({
		type: "ui.response",
		response: { type: "extension_ui_response", id: request.id, ...response } as never,
	});

const submit = (client: PeerClient, text: string) => client.request({ type: "submit", text, intent: "send" });

const pageRows = (request: UiRequest) =>
	(request as unknown as { sections: Array<{ rows: Array<{ id: string; name: string }> }> }).sections.flatMap(
		(section) => section.rows,
	);

describe("the provider pages in the terminal client", () => {
	it("opens /providers as a page and closes it when the client cancels", async () => {
		const { client } = await start();
		expect(await submit(client, "/providers")).toMatchObject({ ok: true, data: { kind: "ran", command: "providers" } });
		const page = await client.uiRequest("page");
		expect((page as unknown as { title: string }).title).toContain("AI providers");
		expect(pageRows(page).map((row) => row.name)).toContain("+ Provider");
		answer(client, page, { cancelled: true });
	});

	it("saves an API key typed into a hidden input", async () => {
		const { client, env } = await start();
		await submit(client, "/providers");
		const page = await client.uiRequest("page");
		answer(client, page, { value: "signin" });
		const chooser = await client.uiRequest("select");
		const options = (chooser as unknown as { options: string[] }).options;
		const label = options.find((option) => option.startsWith("OpenRouter"));
		expect(label).toBeDefined();
		answer(client, chooser, { value: label });
		const method = await client.uiRequest("select");
		answer(client, method, { value: "Add API key" });
		const secret = await client.uiRequest("input");
		expect(secret).toMatchObject({ secret: true });
		answer(client, secret, { value: "sk-or-v1-0123456789abcdef0123456789abcdef" });
		// A machine with a keychain asks where to store the key: the file keeps the test off the real keychain.
		const storage = await client.uiRequest("select");
		const file = (storage as unknown as { options: string[] }).options.find((option) => option.startsWith("Local"));
		answer(client, storage, { value: file });
		await vi.waitFor(
			async () => {
				const saved = await env.runtime.session.modelRuntime.listCredentials({ signal: AbortSignal.timeout(5000) });
				expect(saved.map((credential) => credential.providerId)).toContain("openrouter");
			},
			{ timeout: 30_000 },
		);
		// The model choice after sign-in is the client's own picker, searching the provider's models.
		const picker = await client.uiRequest("open_view");
		expect(picker).toMatchObject({ view: "model", query: "openrouter/" });
		// /logout lists it; picking it (and confirming) removes it.
		await submit(client, "/logout");
		const signOut = await client.wait(
			(frame) =>
				frame.type === "ui.request" && frame.request.method === "select" && frame.request.title.startsWith("Sign out"),
			0,
		);
		const signOutRequest = (signOut as Extract<TerminalHostFrame, { type: "ui.request" }>).request;
		const pick = (signOutRequest as unknown as { options: string[] }).options.find((option) =>
			option.startsWith("OpenRouter"),
		);
		answer(client, signOutRequest, { value: pick });
		const confirmation = (
			(await client.wait(
				(frame) =>
					frame.type === "ui.request" &&
					frame.request.method === "select" &&
					frame.request.id !== signOutRequest.id &&
					frame.request.title.startsWith("Remove"),
				0,
			)) as Extract<TerminalHostFrame, { type: "ui.request" }>
		).request;
		const remove = (confirmation as unknown as { options: string[] }).options.find((option) => option !== "Cancel");
		answer(client, confirmation, { value: remove });
		await vi.waitFor(
			async () => {
				const left = await env.runtime.session.modelRuntime.listCredentials({ signal: AbortSignal.timeout(5000) });
				expect(left.map((credential) => credential.providerId)).not.toContain("openrouter");
			},
			{ timeout: 30_000 },
		);
	});

	it("says /logout has nothing to remove without saved credentials", async () => {
		const { client, env } = await start();
		const since = client.frames.length;
		await submit(client, "/logout");
		const notice = await client.wait(
			(frame) => frame.type === "ui.request" && frame.request.method === "notify",
			since,
		);
		expect(JSON.stringify(notice)).toContain("No stored credentials");
		expect(env.runtime.session.modelRuntime).toBeDefined();
	});

	it("opens the provider page by itself when there is no model", async () => {
		const { client } = await start({ noModel: true });
		const page = await client.uiRequest("page");
		expect((page as unknown as { title: string }).title).toContain("no usable model yet");
		// `/` leaves the page into the prompt, so a command typed at start (and the draft) is not lost to it.
		expect((page as unknown as { leaveOn?: string[] }).leaveOn).toEqual(["/"]);
		answer(client, page, { cancelled: true });
	});
});

describe("/models and /model --set-default", () => {
	it("turns a model off from the page and saves the default with d", async () => {
		const { client, env } = await start();
		await submit(client, "/models");
		const page = await client.uiRequest("page");
		const row = pageRows(page)[0];
		expect(row).toBeDefined();
		answer(client, page, { value: row?.id, key: "d" });
		await vi.waitFor(() => expect(env.runtime.session.settingsManager.getDefaultModel()).toBe("faux-1"));
		const again = await client.wait(
			(frame) => frame.type === "ui.request" && frame.request.method === "page" && frame.request.id !== page.id,
			0,
		);
		const next = (again as Extract<TerminalHostFrame, { type: "ui.request" }>).request;
		answer(client, next, { value: row?.id, key: "t" });
		await vi.waitFor(() =>
			expect(Object.values(env.runtime.session.settingsManager.getHiddenModels()).flat()).toContain("faux-1"),
		);
	});

	it("saves the model of this chat as the global default", async () => {
		const { client, env } = await start();
		const outcome = await submit(client, "/model --set-default");
		expect(outcome).toMatchObject({
			ok: true,
			data: { kind: "ran", command: "model" },
		});
		await client.wait((frame) => /Saved global default model: [^"]*\/faux-1\./.test(JSON.stringify(frame)), 0);
		expect(env.runtime.session.settingsManager.getDefaultModel()).toBe("faux-1");
	});
});

describe("/share, /bug and /debug", () => {
	it("writes the debug log and reports where", async () => {
		const { client, env } = await start();
		const outcome = await submit(client, "/debug");
		expect(outcome).toMatchObject({ ok: true, data: { kind: "report", title: "Debug log written" } });
		expect(existsSync(join(env.dir, "octocode-debug.log"))).toBe(true);
	});

	it("says there is nothing to share before the first message", async () => {
		const { client } = await start();
		expect(await submit(client, "/share")).toMatchObject({
			data: { kind: "ran", command: "share", message: expect.stringContaining("Nothing to share") },
		});
	});

	it("asks the bug questions as dialogs and cancels from the first", async () => {
		const { client } = await start();
		const sent = submit(client, "/bug stuck");
		const editor = await client.uiRequest("editor");
		expect((editor as unknown as { title: string }).title).toContain("Report a bug");
		answer(client, editor, { cancelled: true });
		expect(await sent).toMatchObject({
			data: { kind: "ran", command: "bug", message: "Bug report cancelled\n/status  see versions and paths" },
		});
	});
});
