import type http from "node:http";
import { expect, it, vi } from "vitest";
import { ITEM_OPEN_INTERVAL_MS, ItemRoute } from "../../src/octocode/web-daemon/item-route.ts";
import { LaunchCodes } from "../../src/octocode/web-daemon/launch-code.ts";

const ORIGIN = "http://127.0.0.1:4321";

function setup(openPage = vi.fn(async (_url: string) => true)) {
	let time = 1000;
	const codes = new LaunchCodes();
	const route = new ItemRoute({ origin: () => ORIGIN, codes, openPage, now: () => time });
	const send = async (ref: string, headers: Record<string, string> = {}, remote = "127.0.0.1") => {
		let status = 0;
		let body = "";
		const res = {
			headersSent: false,
			writeHead: (code: number) => (status = code),
			end: (text: string) => (body = text),
		} as unknown as http.ServerResponse;
		const req = { headers, socket: { remoteAddress: remote } } as unknown as http.IncomingMessage;
		await route.handle(req, new URL(`${ORIGIN}/item/${ref}`), res);
		return { status, body };
	};
	return { send, openPage, codes, advance: (ms: number) => (time += ms) };
}

it("opens the item through the opener with a one-time code, and answers without it", async () => {
	const { send, openPage, codes } = setup();
	const answer = await send("B12", { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" });
	expect(answer.status).toBe(200);
	expect(answer.body).toContain("Opened B12 in your browser. You can close this tab.");
	const url = new URL(openPage.mock.calls[0][0]);
	expect(url.origin).toBe(ORIGIN);
	expect(url.pathname).toMatch(/^\/open\/[0-9a-f]{64}$/);
	expect(url.searchParams.get("item")).toBe("B12");
	expect(url.searchParams.get("view")).toBe("board");
	const code = url.pathname.slice("/open/".length);
	expect(answer.body).not.toContain(code);
	expect(codes.take(code)).toBe(true);
});

const WS = "ce04658b-7c62-406f-b82b-f2dbd3e8536f";

it("forwards the link's workspace to the door (`/item/<ws>/<ref>`); the old form opens without one", async () => {
	const { send, openPage } = setup();
	expect((await send(`${WS}/B12`)).status).toBe(200);
	const scoped = new URL(openPage.mock.calls[0][0]);
	expect(scoped.searchParams.get("w")).toBe(WS);
	expect(scoped.searchParams.get("item")).toBe("B12");
	expect(scoped.searchParams.get("view")).toBe("board");
	expect((await send("B13")).status).toBe(200);
	expect(new URL(openPage.mock.calls[1][0]).searchParams.has("w")).toBe(false);
	for (const bad of ["..%2Fx/B1", `${WS}/b1`, `${WS}/B1/x`, `${"x".repeat(129)}/B1`, "/B1"])
		expect((await send(bad)).status, bad).toBe(400);
	expect(openPage).toHaveBeenCalledTimes(2);
});

it("limits opens per workspace and item: the same ref in another workspace still opens", async () => {
	const { send, openPage } = setup();
	await send(`${WS}/B5`);
	await send(`${WS}/B5`);
	await send("other/B5");
	expect(openPage).toHaveBeenCalledTimes(2);
});

it("accepts a request with no Sec-Fetch headers from loopback (a terminal opening the link)", async () => {
	const { send } = setup();
	expect((await send("B1", {}, "::ffff:127.0.0.1")).status).toBe(200);
	expect((await send("B2", {}, "::1")).status).toBe(200);
});

it("refuses a remote peer, a cross-site or non-navigation request, and a bad ref, opening nothing", async () => {
	const { send, openPage } = setup();
	expect((await send("B12", {}, "192.168.1.5")).status).toBe(403);
	expect((await send("B12", {}, "")).status).toBe(403);
	expect((await send("B12", { "sec-fetch-site": "cross-site" })).status).toBe(403);
	expect((await send("B12", { "sec-fetch-site": "same-site" })).status).toBe(403);
	expect((await send("B12", { "sec-fetch-mode": "no-cors" })).status).toBe(403);
	expect((await send("B12", { "sec-fetch-site": "none", "sec-fetch-mode": "cors" })).status).toBe(403);
	for (const bad of ["b12", "B", "B12x", "..%2Fx", "B1234567890"]) expect((await send(bad)).status, bad).toBe(400);
	expect(openPage).not.toHaveBeenCalled();
});

it("opens one tab per item per interval", async () => {
	const { send, openPage, advance } = setup();
	await send("B5");
	const again = await send("B5");
	expect(again.status).toBe(200);
	await send("B6");
	expect(openPage).toHaveBeenCalledTimes(2);
	advance(ITEM_OPEN_INTERVAL_MS);
	await send("B5");
	expect(openPage).toHaveBeenCalledTimes(3);
});

it("says so when no browser could open", async () => {
	const { send } = setup(vi.fn(async () => false));
	const answer = await send("B9");
	expect(answer.status).toBe(503);
	expect(answer.body).toContain("/web item B9");
});

it("retries a failed open at once instead of reporting it opened", async () => {
	const openPage = vi.fn(async (_url: string) => false);
	const { send } = setup(openPage);
	expect((await send("B9")).status).toBe(503);
	openPage.mockResolvedValueOnce(true);
	expect((await send("B9")).status).toBe(200);
	expect(openPage).toHaveBeenCalledTimes(2);
});
