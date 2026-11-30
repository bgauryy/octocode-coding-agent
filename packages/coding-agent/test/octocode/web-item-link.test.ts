import type http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { styleBacklogLines, styleBacklogSummary } from "../../src/octocode/backlog/tool-style.ts";
import { openDoor, LaunchCodes } from "../../src/octocode/web-daemon/launch-code.ts";
import { linkItem } from "../../src/octocode/shared/text.ts";
import {
	itemLinkUrl,
	openItemLink,
	parseItemLink,
	setItemClicksIntercepted,
	setItemDaemonOrigin,
	itemLinksClickable,
	setItemLinkHandler,
	setItemWorkspace,
} from "../../src/octocode/shared/item-ref.ts";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { daemonOpener } from "../../src/octocode/web-daemon/open.ts";
import { parseWebArgs } from "../../src/octocode/workspace/command.ts";
import { followDoor, type DoorLanding } from "./launch-door-helper.ts";

vi.mock("@octocodeai/octocode-tui", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getCapabilities: () => ({ hyperlinks: true, images: null, trueColor: true }),
}));
vi.mock("../../src/octocode/web-daemon/launcher.ts", () => ({
	ensureWebDaemon: async () => ({ origin: "http://127.0.0.1:7", token: "tok", record: {} }),
	waitForSession: async () => true,
	daemonRequest: async () => ({ status: 200, json: () => ({ code: "one-time" }) }),
}));

const ORIGIN = "http://127.0.0.1:4321";
beforeEach(() => setItemDaemonOrigin(ORIGIN));
afterEach(() => {
	setItemDaemonOrigin(undefined);
	setItemWorkspace(undefined);
	setItemLinkHandler(undefined);
	setItemClicksIntercepted(false);
});

const OSC8 = /\u001b\]8;;([^\u001b]*)\u001b\\/g;

/** Opens the launch door with a fresh code and follows its page as a browser would. */
async function door(query: string, blockedStorage = false): Promise<DoorLanding> {
	const codes = new LaunchCodes();
	const code = codes.issue();
	let answer: { status: number; headers: Record<string, string>; body: string } | undefined;
	const res = {
		writeHead: (status: number, headers: Record<string, string>) => {
			answer = { status, headers, body: "" };
		},
		end: (body?: string) => {
			if (answer && body) answer.body += body;
		},
	} as unknown as http.ServerResponse;
	openDoor(new URL(`http://127.0.0.1/open/${code}?${query}`), codes, "launch-token", res, () => undefined);
	if (!answer) throw new Error("The door wrote no answer.");
	const response = new Response(answer.body, { status: answer.status, headers: answer.headers });
	return followDoor(response, { base: "http://127.0.0.1", blockedStorage });
}

/** The launch fragment a browser with blocked storage is sent to. */
const fallbackOf = async (query: string) => new URLSearchParams((await door(query, true)).to.hash.slice(1));

it("carries an item ref through the launch door to the item's sheet", async () => {
	const { to, access } = await door("s=s1&view=board&item=B12");
	expect(to.hash).toBe("#B12");
	expect(access).toBe("launch-token");
	const fallback = await fallbackOf("s=s1&view=board&item=B12");
	expect(fallback.get("item")).toBe("B12");
	expect(fallback.get("access")).toBe("launch-token");
});

const WS = "ce04658b-7c62-406f-b82b-f2dbd3e8536f";

it("opens an item link's workspace page: the door sends `w=` to `/w/<id>/` and the item's sheet", async () => {
	const { to, access } = await door(`w=${WS}&view=board&item=B12`);
	expect(to.pathname).toBe(`/w/${WS}/`);
	expect(to.search).toBe("");
	expect(to.hash).toBe("#B12");
	expect(access).toBe("launch-token");
	const fallback = await fallbackOf(`w=${WS}&view=board&item=B12`);
	expect(fallback.get("item")).toBe("B12");
	expect(fallback.get("view")).toBe("board");
	expect(fallback.get("access")).toBe("launch-token");
	// A session launch keeps its scope as before: the launch workspace wins.
	const session = (await door("s=s1&view=board")).to;
	expect(session.pathname + session.search + session.hash).toBe("/?s=s1#board");
	for (const bad of ["../x", "a/b", "x".repeat(129), ""])
		expect((await door(`w=${encodeURIComponent(bad)}&item=B1`)).to.pathname, bad).toBe("/");
});

it("links an item to its workspace once the session's workspace is known, and parses both link forms", () => {
	expect(itemLinkUrl("B7"), "workspace unknown").toBe(`${ORIGIN}/item/B7`);
	setItemWorkspace(WS);
	expect(itemLinkUrl("B7")).toBe(`${ORIGIN}/item/${WS}/B7`);
	expect(linkItem("B7", "B7")).toContain(`${ORIGIN}/item/${WS}/B7`);
	expect(parseItemLink(`${ORIGIN}/item/${WS}/B12`)).toBe("B12");
	for (const bad of [`${ORIGIN}/item/../B12`, `${ORIGIN}/item/${WS}/B12/x`, `${ORIGIN}/item/${"x".repeat(129)}/B1`])
		expect(parseItemLink(bad), bad).toBeUndefined();
});

it("hands a click to this session only for its own workspace; another workspace's link goes to the daemon", () => {
	const handler = vi.fn();
	const fallback = vi.fn();
	setItemWorkspace(WS);
	setItemLinkHandler(handler);
	openItemLink(`${ORIGIN}/item/${WS}/B5`, fallback);
	openItemLink(`${ORIGIN}/item/B6`, fallback);
	openItemLink(`${ORIGIN}/item/other-ws/B7`, fallback);
	expect(handler.mock.calls).toEqual([["B5"], ["B6"]]);
	expect(fallback).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/item/other-ws/B7`);
});

it("drops an item that is not a backlog ref", async () => {
	for (const item of ["b12", "B12/edit", "../x", "B", "B1234567890"]) {
		expect((await door(`view=board&item=${encodeURIComponent(item)}`)).to.hash, item).toBe("#board");
		expect((await fallbackOf(`view=board&item=${encodeURIComponent(item)}`)).get("item"), item).toBeNull();
	}
});

it("parses /web arguments", () => {
	expect(parseWebArgs("")).toEqual({ view: "activity" });
	expect(parseWebArgs("backlogs")).toEqual({ view: "board" });
	expect(parseWebArgs("item B90")).toEqual({ view: "board", item: "B90" });
	expect(parseWebArgs("item b90")).toEqual({ view: "board", item: "B90" });
	for (const bad of ["item", "item T7", "item B1 B2", "backlogs B1", "nope"])
		expect(parseWebArgs(bad), bad).toBeUndefined();
});

it("opens the item through the daemon with a one-time code and no token", async () => {
	const open = vi.fn(async () => undefined);
	const opener = daemonOpener(
		{ ensure: async () => ({ sessionId: "s1", port: 1, close: async () => undefined }) },
		{ env: { DISPLAY: ":0" }, open },
	);
	const ctx = { hasUI: true, ui: { notify: vi.fn() } } as never;
	await opener(ctx, "board", "B90");
	const url = new URL(String(open.mock.calls[0]));
	expect(url.pathname).toBe("/open/one-time");
	expect(url.searchParams.get("item")).toBe("B90");
	expect(url.href).not.toContain("tok");
});

it("prints the item address instead of opening a browser over SSH", async () => {
	const open = vi.fn(async () => undefined);
	const notify = vi.fn();
	const opener = daemonOpener(
		{ ensure: async () => ({ sessionId: "s1", port: 1, close: async () => undefined }) },
		{ env: { SSH_CONNECTION: "1 2 3 4" }, open },
	);
	const result = await opener({ hasUI: true, ui: { notify } } as never, "board", "B90");
	expect(open).not.toHaveBeenCalled();
	expect(notify.mock.calls[0]?.[0]).toContain("/open/one-time");
	expect(result).toMatchObject({ opened: false });
});

it("gives a printed address to the terminal only: every redacted copy hides the one-time code", async () => {
	const notify = vi.fn();
	// What app-window.ts answers with OCTOCODE_OPEN_BROWSER=0: nothing opened, here is the address.
	const opener = daemonOpener(
		{ ensure: async () => ({ sessionId: "s1", port: 1, close: async () => undefined }) },
		{ open: async (url) => `Opening a browser is turned off (OCTOCODE_OPEN_BROWSER=0). Open this link: ${url}` },
	);
	const result = await opener({ hasUI: true, ui: { notify } } as never, "activity");
	const said = String(notify.mock.calls[0]?.[0]);
	expect(said).toContain("/open/one-time?s=s1&view=activity");
	expect(said).toContain("The link works once, within 5 minutes.");
	expect(result).toMatchObject({ opened: false });
	// The session's pages, the devices following it, the session file and the model get the redacted text.
	expect(redactSecrets(said)).not.toContain("one-time");
	expect(redactSecrets(said)).toContain("/open/[redacted]");
});

it("draws a backlog id as an OSC 8 link, and as plain text without hyperlink support", () => {
	const linked = linkItem("B12", "B12", true);
	expect([...linked.matchAll(OSC8)].map((m) => m[1]).filter(Boolean)).toEqual([`${ORIGIN}/item/B12`]);
	expect(linked.replace(OSC8, "")).toBe("B12");
	expect(linkItem("B12", "B12", false)).toBe("B12");
	expect(linkItem("x", "nope", true)).toBe("x");
});

it("links the id on a backlog result line and leaves the text unchanged", () => {
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as never;
	const text = "B90 [ongoing p1] Clickable ids #web\nT7 [todo] a step";
	const on = styleBacklogLines(theme, text, true);
	expect(on[0]).toContain(`${ORIGIN}/item/B90`);
	expect(on.join("\n").replace(OSC8, "")).toBe(text);
	expect(styleBacklogLines(theme, text, false).join("\n")).toBe(text);
});

it("highlights a one-item result line: linked id, state in its colour, the whole title", () => {
	const theme = { fg: (c: string, t: string) => `<${c}>${t}</>`, bold: (t: string) => `*${t}*` } as never;
	const title = "Audit terminal highlighting of every input and output path in the app";
	const done = styleBacklogSummary(theme, `B289 → done · ${title}`, true)!;
	expect(done).toContain(`${ORIGIN}/item/B289`);
	expect(done).toContain("*<success>done</>*");
	expect(done).toContain(`*<text>${title}</>*`);
	const plain = (styled: string) => styled.replace(OSC8, "").replace(/<[a-zA-Z]*>|<\/>|\*/g, "");
	expect(plain(styleBacklogSummary(theme, `Added B3 · todo · ${title}`, false)!)).toBe(`Added B3 · todo · ${title}`);
	expect(styleBacklogSummary(theme, "B4 → closed · x", false)).toContain("<dim>closed</>");
	// Title text is model-written: terminal controls never reach the screen.
	expect(styleBacklogSummary(theme, "B5 → todo · a\u001b]8;;http://x\u0007b", false)).not.toContain("\u001b");
	expect(styleBacklogSummary(theme, "3 items", false)).toBeUndefined();
});

it("routes a clicked item link to the handler and any other URL to the fallback", () => {
	const handler = vi.fn();
	const fallback = vi.fn();
	setItemLinkHandler(handler);
	openItemLink(itemLinkUrl("B5")!, fallback);
	openItemLink("https://example.com/", fallback);
	setItemLinkHandler(undefined);
	expect(handler).toHaveBeenCalledWith("B5");
	expect(fallback).toHaveBeenCalledOnce();
	expect(fallback).toHaveBeenCalledWith("https://example.com/");
	expect(parseItemLink("http://127.0.0.1:1/item/x")).toBeUndefined();
});

it("parses the daemon item address on any loopback port, and nothing else", () => {
	expect(parseItemLink("http://127.0.0.1:4321/item/B12")).toBe("B12");
	expect(parseItemLink("http://localhost:80/item/B1")).toBe("B1");
	for (const bad of [
		"http://example.com/item/B12",
		"https://127.0.0.1:4321/item/B12",
		"http://127.0.0.1:4321/item/B12/x",
		"http://127.0.0.1:4321/item/b12",
		"http://127.0.0.1:4321/open/B12",
		"not a url",
	])
		expect(parseItemLink(bad), bad).toBeUndefined();
});

it("an item click with no handler goes to the fallback, which reaches the daemon route", () => {
	const fallback = vi.fn();
	openItemLink(itemLinkUrl("B5")!, fallback);
	expect(fallback).toHaveBeenCalledWith(`${ORIGIN}/item/B5`);
});

it("draws a link only where a daemon address is known or fullscreen has a handler", () => {
	const drawn = () => linkItem("B7", "B7") !== "B7";
	setItemDaemonOrigin(undefined);
	expect(itemLinkUrl("B7"), "no daemon").toBeUndefined();
	expect(drawn(), "no daemon, no handler").toBe(false);
	setItemLinkHandler(() => undefined);
	expect(drawn(), "regular mode with a handler only").toBe(false);
	setItemClicksIntercepted(true);
	expect(itemLinksClickable(), "fullscreen with a handler").toBe(true);
	// Without a daemon address the link target does not exist, so nothing is drawn.
	expect(drawn()).toBe(false);
	setItemDaemonOrigin(ORIGIN);
	setItemClicksIntercepted(false);
	setItemLinkHandler(undefined);
	expect(drawn(), "daemon known").toBe(true);
	expect(itemLinkUrl("B7")).toBe(`${ORIGIN}/item/B7`);
});
