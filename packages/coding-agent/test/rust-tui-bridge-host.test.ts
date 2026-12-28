import { join } from "node:path";
import type * as OpenTarget from "@octocodeai/octocode-common/open-target";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { resetCapabilitiesCache, setCapabilityOverrides } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getWarningRegistry } from "../src/core/application/warnings.ts";
import type { FeatureSetup } from "../src/core/features/index.ts";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { setItemLinkHandler } from "../src/octocode/shared/item-ref.ts";
import { type PageChoice, showCommandPage } from "../src/octocode/shared/page.ts";
import { generateSystemThemeColors } from "../src/theme/system-theme.ts";
import { theme } from "../src/theme/theme.ts";
import { setTerminalColors } from "../src/theme/theme-terminal.ts";
import { createPeer, helloFrame, lastQueue, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * What the bridge serves the client beyond the session itself: settings resolved by their owners, the theme with its
 * faint and terminal-default tokens, pages, the busy layer, countdowns the client can hold, widgets that go with their
 * features, the host paths of `/import` and `/changelog`, the queue list over the lines the bridge holds, and
 * redacted session content. Each runs over the real fd-3 transport against a real runtime with a faux model.
 */

// The system handler never runs here: each target it would open is recorded instead.
const systemOpened = vi.hoisted(() => [] as string[]);
vi.mock("@octocodeai/octocode-common/open-target", async (importOriginal) => ({
	...(await importOriginal<typeof OpenTarget>()),
	openTarget: async (target: string) => {
		systemOpened.push(target);
	},
}));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	setCapabilityOverrides({});
	resetCapabilitiesCache();
	// The colours a client reported are the process's.
	setTerminalColors({});
});

/** A terminal the capability detection knows nothing special about: no image protocol, no colour switch. */
function plainTerminal(): void {
	for (const name of [
		"TERM_PROGRAM",
		"TERMINAL_EMULATOR",
		"COLORTERM",
		"KITTY_WINDOW_ID",
		"GHOSTTY_RESOURCES_DIR",
		"WEZTERM_PANE",
		"WARP_SESSION_ID",
		"WARP_TERMINAL_SESSION_UUID",
		"ITERM_SESSION_ID",
		"WT_SESSION",
		"NO_COLOR",
		"FORCE_COLOR",
		"TMUX",
		"STY",
		"ZELLIJ",
	])
		vi.stubEnv(name, undefined);
	vi.stubEnv("TERM", "xterm-256color");
	resetCapabilitiesCache();
}

interface Seen {
	confirmed: boolean[];
	pages: Array<PageChoice | undefined>;
}

/** The test's feature: a widget at session start, a timed confirmation and a page. */
const hostFeature = (seen: Seen) => (api: FeatureSetup) => {
	api.bus.on("session_start", (_event, ctx) => {
		ctx.ui.setWidget("bridge-widget", ["drawn by the feature"]);
	});
	api.commands.register("timed", {
		description: "Asks twice at once, each with the same countdown",
		handler: async (_args, ctx) => {
			const ask = (title: string) => ctx.ui.confirm(title, "It runs at once.", { timeout: 400 });
			seen.confirmed.push(...(await Promise.all([ask("Go on?"), ask("And this?")])));
		},
	});
	api.commands.register("say", {
		description: "Shows its text as a notice",
		handler: async (args, ctx) => {
			ctx.ui.notify(args, "info");
		},
	});
	api.commands.register("rules", {
		description: "Shows a page",
		handler: async (_args, ctx) => {
			seen.pages.push(
				await showCommandPage(ctx.ui, {
					title: "Rules",
					notes: ["Rules apply here."],
					sections: [{ heading: "Allowed", rows: [{ id: "r1", name: "bash: npm test", keys: { d: "delete" } }] }],
				}),
			);
		},
	});
};

async function start(extra: { debugLog?: string } = {}) {
	const peer = createPeer();
	cleanups.push(peer.close);
	const seen: Seen = { confirmed: [], pages: [] };
	const env = await createBridgeRuntime({ feature: hostFeature(seen) });
	cleanups.push(env.cleanup);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		client: peer.client,
		consoleLogFile: join(env.dir, "console.log"),
		createFolderTrustAsker: () => async () => ({ ok: true }),
		...extra,
	});
	const client = await peer.connected;
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
	});
	return { env, client, outcome, seen };
}

const ofType = <T extends TerminalHostFrame["type"]>(client: PeerClient, type: T, since = 0) =>
	client.frames.slice(since).filter((frame): frame is Extract<TerminalHostFrame, { type: T }> => frame.type === type);

async function finish(client: PeerClient, outcome: Promise<RustTuiOutcome>) {
	expect(client.invalid).toEqual([]);
	client.exit(0);
	expect(await outcome).toMatchObject({ kind: "exited" });
}

describe("the bridge's host frames", () => {
	it("orders the picker refresh after saving Auto suggestions without waiting for an acknowledgement", async () => {
		const { client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const key = "terminal.nextSteps";
		for (const value of [false, true]) {
			const [saved, refreshed] = await Promise.all([
				client.request({ type: "settings.set", key, value }),
				client.request({ type: "settings.list" }),
			]);
			expect(saved).toMatchObject({ ok: true });
			expect(refreshed).toMatchObject({
				ok: true,
				data: { settings: expect.arrayContaining([expect.objectContaining({ key, value })]) },
			});
		}
		await finish(client, outcome);
	}, 60_000);

	it("sends the settings their owners resolve: extras, hover, input timeouts and mouse notices", async () => {
		for (const name of ["TMUX", "STY", "ZELLIJ"]) vi.stubEnv(name, undefined);
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("OCTOCODE_TUI_ESC_TIMEOUT", "77");
		const { client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const [meta] = ofType(client, "host.meta");
		expect(meta?.settings).toMatchObject({ extras: false, hover: true });
		expect(meta?.settings.interaction.escTimeoutMs).toBe(77);
		const notices = meta?.settings.interaction.mouseNotices;
		expect([notices?.on, notices?.off, notices?.selectionHint].every((text) => !!text)).toBe(true);

		// The extras follow their setting: one frame, `host.meta`, carries the new settings.
		const since = client.frames.length;
		expect(await client.request({ type: "settings.set", key: "terminal.rustTuiExtras", value: true })).toMatchObject({
			ok: true,
		});
		const changed = client.frames.slice(since).filter((frame) => frame.type.startsWith("host."));
		expect(changed.map((frame) => frame.type)).toEqual(["host.meta"]);
		expect(ofType(client, "host.meta", since)[0]?.settings).toMatchObject({ extras: true });
		// A screen reader reads no hover.
		const next = client.frames.length;
		await client.request({ type: "settings.set", key: "terminal.screenReader", value: true });
		expect(ofType(client, "host.meta", next).at(-1)?.settings).toMatchObject({ screenReader: true, hover: false });
		await finish(client, outcome);
	}, 60_000);

	it("sends the warnings registry in host.meta and again when it changes", async () => {
		const { client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const registry = getWarningRegistry();
		const id = "test:bridge-warnings";
		cleanups.push(() => registry.resolve(id));
		const since = client.frames.length;
		registry.report({
			id,
			source: "settings",
			severity: "warning",
			title: "A setting was ignored",
			detail: ["line 3"],
			fix: { command: "/settings" },
		});
		await client.wait(
			(frame) => frame.type === "host.meta" && frame.warnings?.some((entry) => entry.id === id) === true,
		);
		const sent = ofType(client, "host.meta", since)
			.at(-1)
			?.warnings?.find((entry) => entry.id === id);
		expect(sent).toMatchObject({ title: "A setting was ignored", fix: { command: "/settings" }, count: 1 });
		registry.resolve(id);
		await client.wait(
			(frame) => frame.type === "host.meta" && frame.warnings?.find((entry) => entry.id === id)?.resolved === true,
		);
		await finish(client, outcome);
	}, 60_000);

	it("applies the settings' terminal overrides again after a change: colour mode and sixel images", async () => {
		plainTerminal();
		vi.stubEnv("OCTOCODE_IMAGE_PROTOCOL", "sixel");
		const { client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		// Nothing detected and the extras off: no image protocol, and no image probe.
		expect(ofType(client, "host.meta")[0]?.terminal).toMatchObject({ images: false, colorMode: "256color" });
		expect(ofType(client, "host.meta")[0]?.terminal.imageProtocol).toBeUndefined();

		let since = client.frames.length;
		await client.request({ type: "settings.set", key: "terminal.trueColor", value: true });
		expect(ofType(client, "host.meta", since).at(-1)?.terminal.colorMode).toBe("truecolor");
		// Sixel is the Rust client's alone: only with its extras on.
		since = client.frames.length;
		await client.request({ type: "settings.set", key: "terminal.rustTuiExtras", value: true });
		expect(ofType(client, "host.meta", since).at(-1)?.terminal).toMatchObject({ images: true, imageProtocol: "sixel" });
		await finish(client, outcome);
	}, 60_000);

	it("sends the theme for the terminal's appearance, with the system theme's faint and terminal tokens", async () => {
		const { client, outcome } = await start();
		client.send(helloFrame({ terminal: { appearance: "light" } }));
		await client.wait((frame) => frame.type === "snapshot");
		const [meta] = ofType(client, "host.meta");
		expect(meta?.theme).toMatchObject({
			name: "octocode-light",
			appearance: "light",
			terminal: { appearance: "light" },
		});

		const since = client.frames.length;
		expect(await client.request({ type: "theme.set", name: "system", preview: true })).toMatchObject({ ok: true });
		const system = ofType(client, "host.meta", since).at(-1)?.theme;
		expect(system?.name).toBe("system");
		// Tokens the generated theme leaves to the terminal, and those it draws faint, travel by name.
		expect(system?.defaults?.length).toBeGreaterThan(0);
		for (const token of [...(system?.dim ?? []), ...(system?.defaults ?? [])])
			expect(system?.colors[token]).toMatch(/^#[0-9a-f]{6}$/i);

		// The terminal turning dark brings the theme for it.
		const darker = client.frames.length;
		client.send({ type: "terminal.appearance", appearance: "dark" });
		const next = await client.wait(
			(frame) => frame.type === "host.meta" && frame.theme.terminal?.appearance === "dark",
			darker,
		);
		expect(next).toMatchObject({ theme: { name: "system" } });
		await finish(client, outcome);
	}, 60_000);

	it("generates the system theme from the colours the terminal reported, and follows a change of them alone", async () => {
		const palette = Array.from({ length: 16 }, (_, index) => `#${(index * 16).toString(16).padStart(2, "0")}3050`);
		const reported = { foreground: "#d8d8d8", background: "#102030", palette };
		const rgb = (hex: string) => ({
			r: Number.parseInt(hex.slice(1, 3), 16),
			g: Number.parseInt(hex.slice(3, 5), 16),
			b: Number.parseInt(hex.slice(5, 7), 16),
		});
		// What the host draws for the same terminal (`createSystemTheme` once the colour query answered).
		const nodeAccent = (colors: typeof reported) => {
			const value = generateSystemThemeColors({
				foreground: rgb(colors.foreground),
				background: rgb(colors.background),
				palette: colors.palette.map(rgb),
				saturation: 1,
			}).colors.accent;
			return typeof value === "string" ? value.toLowerCase() : value;
		};
		const { client, outcome } = await start();
		client.send(helloFrame({ terminal: { appearance: "dark", colors: reported } }));
		await client.wait((frame) => frame.type === "snapshot");
		await client.request({ type: "theme.set", name: "system", preview: true });
		const first = ofType(client, "host.meta").at(-1)?.theme;
		expect(first?.name).toBe("system");
		expect(first?.colors.accent?.toLowerCase()).toBe(nodeAccent(reported));

		// A re-read on focus-in that found other colours under the same appearance brings the theme made from them.
		const since = client.frames.length;
		const deeper = { ...reported, background: "#000814" };
		client.send({ type: "terminal.appearance", appearance: "dark", colors: deeper });
		const next = await client.wait((frame) => frame.type === "host.meta", since);
		expect(next.type === "host.meta" && next.theme.colors.accent?.toLowerCase()).toBe(nodeAccent(deeper));
		expect(next.type === "host.meta" && next.theme.colors).not.toEqual(first?.colors);
		await finish(client, outcome);
	}, 60_000);
});

describe("the host's own theme", () => {
	it("follows the terminal's colours, so host-drawn messages are drawn in the theme the client shows", async () => {
		plainTerminal();
		const palette = Array.from({ length: 16 }, (_, index) => `#${(index * 16).toString(16).padStart(2, "0")}3050`);
		const reported = { foreground: "#d8d8d8", background: "#102030", palette };
		const { client, outcome } = await start();
		client.send(helloFrame({ terminal: { appearance: "dark", colors: reported } }));
		await client.wait((frame) => frame.type === "snapshot");
		await client.request({ type: "theme.set", name: "system", preview: true });
		const before = theme.fg("accent", "x");

		const since = client.frames.length;
		client.send({
			type: "terminal.appearance",
			appearance: "dark",
			colors: {
				...reported,
				background: "#000814",
				foreground: "#fefefe",
				palette: palette.map((c) => c.replace("30", "a0")),
			},
		});
		await client.wait((frame) => frame.type === "host.meta", since);
		expect(theme.fg("accent", "x")).not.toBe(before);
		await finish(client, outcome);
	}, 60_000);
});

describe("the bridge's dialogs", () => {
	it("stops a timed confirmation's countdown on ui.hold, and lets an unheld one close with its default", async () => {
		const { client, outcome, seen } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");

		const ran = client.request({ type: "submit", text: "/timed", intent: "send" });
		const first = await client.uiRequest("confirm");
		const second = await client.uiRequest("confirm");
		expect([first, second]).toMatchObject([{ timeout: 400 }, { timeout: 400 }]);
		client.send({ type: "ui.hold", id: first.id });
		// The second countdown started after the first: once it closed the second, the first would have closed already.
		await client.wait((frame) => frame.type === "ui.dismiss" && frame.id === second.id, 0);
		expect(ofType(client, "ui.dismiss").some((frame) => frame.id === first.id)).toBe(false);
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: first.id, confirmed: true } });
		await ran;
		await vi.waitFor(() => expect(seen.confirmed).toEqual([true, false]));
		await finish(client, outcome);
	}, 60_000);

	it("draws a command page and answers with the row and key the page offered", async () => {
		const { client, outcome, seen } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");

		const opened = client.request({ type: "submit", text: "/rules", intent: "send" });
		const page = await client.uiRequest("page");
		expect(page).toMatchObject({
			title: "Rules",
			notes: ["Rules apply here."],
			sections: [{ heading: "Allowed", rows: [{ id: "r1", keys: { d: "delete" } }] }],
		});
		client.send({
			type: "ui.response",
			response: { type: "extension_ui_response", id: page.id, value: "r1", key: "d" },
		});
		await opened;
		await vi.waitFor(() => expect(seen.pages).toEqual([{ id: "r1", key: "d" }]));

		// A row or key the page did not offer closes it unanswered.
		const again = client.request({ type: "submit", text: "/rules", intent: "send" });
		const second = await client.uiRequest("page");
		client.send({
			type: "ui.response",
			response: { type: "extension_ui_response", id: second.id, value: "r1", key: "x" },
		});
		await again;
		await vi.waitFor(() => expect(seen.pages).toEqual([{ id: "r1", key: "d" }, undefined]));
		await finish(client, outcome);
	}, 60_000);

	it("shows a side question at once and replaces its block with the answer, after the submit's answer", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		env.faux.setResponses([fauxReply("the side answer")]);
		const response = await client.request({ type: "submit", text: "/btw what is the answer?", intent: "send" });
		expect(response).toMatchObject({
			data: { kind: "report", title: "Side question", markdown: expect.stringContaining("Answering… (/btw --cancel") },
		});
		const { id } = response.ok ? (response.data as { id: string }) : { id: "" };
		const update = await client.wait(
			(frame) => frame.type === "report" && frame.id === id,
			client.frames.indexOf(response),
		);
		expect(update).toMatchObject({ title: "Side question" });
		expect((update as { markdown: string }).markdown).toContain("the side answer");
		// The block was the client's before its first update.
		expect(client.frames.indexOf(response)).toBeLessThan(client.frames.indexOf(update));

		// `/diff` shows its block while it reads the repository, then the changes (here, why there are none to read).
		const diff = await client.request({ type: "submit", text: "/diff", intent: "send" });
		expect(diff).toMatchObject({
			data: { kind: "report", title: "Repository diff", markdown: "Reading repository changes…" },
		});
		const diffId = diff.ok ? (diff.data as { id: string }).id : "";
		expect(diffId).not.toBe(id);
		expect(
			await client.wait((frame) => frame.type === "report" && frame.id === diffId, client.frames.indexOf(diff)),
		).toMatchObject({ title: "Repository diff" });
		await finish(client, outcome);
	}, 60_000);

	it("opens a backlog item link the session drew as the item, not in the browser", async () => {
		const opened: string[] = [];
		setItemLinkHandler((ref) => opened.push(ref));
		cleanups.push(() => setItemLinkHandler(undefined));
		const { client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const link = "http://127.0.0.1:4555/item/B12";
		expect(await client.request({ type: "submit", text: `/say ${link}`, intent: "send" })).toMatchObject({ ok: true });
		await client.wait((frame) => frame.type === "ui.request" && JSON.stringify(frame).includes(link), 0);
		expect(await client.request({ type: "open", target: link })).toMatchObject({ ok: true, data: {} });
		expect(opened).toEqual(["B12"]);
		expect(systemOpened).toEqual([]);
		await finish(client, outcome);
	}, 60_000);

	it("clears a feature's widget before a reload, and the reloaded feature draws it again", async () => {
		const { client, outcome } = await start();
		client.send(helloFrame());
		const isWidget = (frame: TerminalHostFrame, drawn: boolean) =>
			frame.type === "ui.request" &&
			frame.request.method === "setWidget" &&
			frame.request.widgetKey === "bridge-widget" &&
			(frame.request.widgetLines !== undefined) === drawn;
		await client.wait((frame) => isWidget(frame, true), 0);
		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/reload", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "reload" },
		});
		const cleared = await client.wait((frame) => isWidget(frame, false), since);
		await client.wait((frame) => isWidget(frame, true), client.frames.indexOf(cleared));
		await finish(client, outcome);
	}, 60_000);
});

describe("the queue list over the bridge's held lines", () => {
	it("lists, edits, moves, removes and clears the lines carried over a session switch", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		expect(ofType(client, "host.queue").length).toBeGreaterThan(0);
		env.faux.setResponses([
			(_context, options) =>
				new Promise((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(fauxReply("stopped")), { once: true }),
				),
		]);
		await client.request({ type: "submit", text: "start a run", intent: "send" });
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(true));
		await client.request({ type: "submit", text: "first", intent: "followUp" });
		await client.request({ type: "submit", text: "second", intent: "followUp" });
		await client.request({ type: "submit", text: "/new", intent: "send" });

		await vi.waitFor(() => expect(lastQueue(client)?.items).toHaveLength(2));
		const items = lastQueue(client)?.items ?? [];
		expect(items.map(({ text, mode }) => ({ text, mode }))).toEqual([
			{ text: "first", mode: "followUp" },
			{ text: "second", mode: "followUp" },
		]);
		const [first, second] = items;

		// An edit holds the line, then releases it with the new text, in its place.
		await client.request({ type: "invoke", op: "holdQueuedInput", args: [first?.id ?? ""] });
		expect(
			await client.request({ type: "invoke", op: "releaseQueuedInput", args: [first?.id ?? "", "first, edited"] }),
		).toMatchObject({ data: { outcome: "queued" } });
		expect(
			await client.request({
				type: "rpc",
				command: { type: "move_queued", queueId: second?.id ?? "", direction: "up" },
			}),
		).toMatchObject({ data: { moved: true } });
		expect(lastQueue(client)?.held.map(({ text }) => text)).toEqual(["second", "first, edited"]);

		// A held line changes kind: it goes last among the steering lines.
		expect(
			await client.request({ type: "invoke", op: "setQueuedInputMode", args: [first?.id ?? "", "steer"] }),
		).toMatchObject({ data: true });
		// The queue is published in delivery order: the steering line goes before the follow-up one.
		expect(lastQueue(client)?.held).toMatchObject([
			{ text: "first, edited", mode: "steer" },
			{ text: "second", mode: "followUp" },
		]);
		await client.request({ type: "invoke", op: "setQueuedInputMode", args: [first?.id ?? "", "followUp"] });
		// Held for an edit and released with new text, it stays carried: Enter in an empty editor still sends it.
		expect(await client.request({ type: "invoke", op: "holdQueuedInput", args: [second?.id ?? ""] })).toMatchObject({
			data: { id: second?.id, held: true },
		});
		expect(
			await client.request({ type: "invoke", op: "releaseQueuedInput", args: [second?.id ?? "", "second, edited"] }),
		).toMatchObject({ data: { outcome: "queued" } });
		expect(
			await client.request({ type: "rpc", command: { type: "remove_queued", queueId: first?.id ?? "" } }),
		).toMatchObject({ data: { removed: true } });
		expect(await client.request({ type: "rpc", command: { type: "clear_queue" } })).toMatchObject({
			data: { steering: [], followUp: ["second, edited"] },
		});
		expect(lastQueue(client)).toMatchObject({ held: [], steering: [], followUp: [] });
		await finish(client, outcome);
	}, 60_000);
});

describe("holding a line for an edit", () => {
	it("publishes held:true for a line the bridge holds, and drops it on release", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		env.faux.setResponses([
			(_context, options) =>
				new Promise((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(fauxReply("stopped")), { once: true }),
				),
		]);
		await client.request({ type: "submit", text: "start a run", intent: "send" });
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(true));
		await client.request({ type: "submit", text: "carried line", intent: "followUp" });
		await client.request({ type: "submit", text: "/new", intent: "send" });
		await vi.waitFor(() => expect(lastQueue(client)?.items).toHaveLength(1));
		const [item] = lastQueue(client)?.items ?? [];
		expect(item).toMatchObject({ text: "carried line", carried: true });
		expect(item?.held).toBeUndefined();

		await client.request({ type: "invoke", op: "holdQueuedInput", args: [item?.id ?? ""] });
		expect(lastQueue(client)?.items).toMatchObject([{ id: item?.id, held: true, carried: true }]);

		await client.request({ type: "invoke", op: "releaseQueuedInput", args: [item?.id ?? ""] });
		const released = lastQueue(client)?.items ?? [];
		expect(released).toHaveLength(1);
		expect(released[0]?.held).toBeUndefined();
		await finish(client, outcome);
	}, 60_000);
});

describe("a session message released with no run left", () => {
	it("is sent by the bridge, never handed back to the client", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		let finishRun: (() => void) | undefined;
		env.faux.setResponses([
			() => new Promise((resolve) => (finishRun = () => resolve(fauxReply("first done")))),
			fauxReply("second done"),
		]);
		await client.request({ type: "submit", text: "start a run", intent: "send" });
		await vi.waitFor(() => expect(finishRun).toBeDefined());
		await client.request({ type: "submit", text: "queued for later", intent: "followUp" });
		await vi.waitFor(() => expect(lastQueue(client)?.items).toHaveLength(1));
		const [item] = lastQueue(client)?.items ?? [];
		expect(await client.request({ type: "invoke", op: "holdQueuedInput", args: [item?.id ?? ""] })).toMatchObject({
			data: { held: true },
		});
		// The run ends while the message is held: it waits for its release, not for a run.
		finishRun?.();
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(false));
		expect(
			await client.request({ type: "invoke", op: "releaseQueuedInput", args: [item?.id ?? "", "sent after the edit"] }),
		).toMatchObject({ data: { outcome: "sent" } });
		await vi.waitFor(() => expect(JSON.stringify(env.runtime.session.messages)).toContain("sent after the edit"));
		await env.runtime.session.waitForIdle();
		await finish(client, outcome);
	}, 60_000);
});

describe("what the client may ask for", () => {
	it("lists the themes with their appearance and the setting's light/dark pair, and says why an RPC is refused", async () => {
		const { client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const listed = await client.request({ type: "themes.list" });
		expect(listed).toMatchObject({
			data: {
				auto: { lightTheme: "octocode-light", darkTheme: "octocode-dark" },
				themes: expect.arrayContaining([expect.objectContaining({ name: "octocode-dark", appearance: "dark" })]),
			},
		});
		// An RPC outside the allowlist is answered with what to use instead.
		const refused = client.wait((frame) => frame.type === "response" && frame.id === "tui-refused");
		client.send({ type: "rpc", id: "tui-refused", command: { type: "prompt", message: "hi" } } as never);
		expect(await refused).toMatchObject({ ok: false, error: expect.stringContaining("submit") });
		await finish(client, outcome);
	}, 60_000);
});

describe("session content the client reads", () => {
	it("redacts credentials in the session tree", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		env.faux.setResponses([fauxReply(`the token is ${secret}`)]);
		await client.request({ type: "submit", text: "what is the token?", intent: "send" });
		await env.runtime.session.waitForIdle();
		const tree = await client.request({ type: "rpc", command: { type: "get_tree" } });
		expect(tree).toMatchObject({ ok: true });
		expect(JSON.stringify(tree)).toContain("the token is");
		expect(JSON.stringify(tree)).not.toContain(secret);
		await finish(client, outcome);
	}, 60_000);
});
