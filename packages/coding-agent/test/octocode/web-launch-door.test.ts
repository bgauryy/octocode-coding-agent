import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LAUNCH_ACCESS_KEY } from "@octocodeai/octocode-contracts";
import { LaunchCodes, openDoor } from "../../src/octocode/browser/launch-code.ts";
import { followDoor } from "./launch-door-helper.ts";

const TOKEN = `launch-${"f00d".repeat(16)}`;
const WS = "ce04658b-7c62-406f-b82b-f2dbd3e8536f";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

/** A page server reduced to its door: `GET /open/<code>` answered by `openDoor` with the server's launch token. */
async function doorServer() {
	const codes = new LaunchCodes();
	const server = http.createServer((req, res) => {
		const reply = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		openDoor(new URL(req.url ?? "/", "http://127.0.0.1"), codes, TOKEN, res, reply);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const open = (query: string, code = codes.issue()) =>
		fetch(`${origin}/open/${code}?${query}`, { redirect: "manual" });
	return { open, origin, codes };
}

describe("the one-time launch door", () => {
	it("never puts the launch token in a URL the browser records", async () => {
		const { open } = await doorServer();
		const door = await open("s=sess-1&view=activity");
		expect(door.headers.get("location")).toBeNull();
		for (const [name, value] of door.headers) expect(value, name).not.toContain(TOKEN);
		const { to } = await followDoor(door);
		expect(to.href).not.toContain(TOKEN);
	});

	it("leaves the token in session storage and lands on the page, session and view", async () => {
		const { open, origin } = await doorServer();
		const door = await open("s=sess-1&view=activity");
		expect(door.status).toBe(200);
		const { to, access, storage } = await followDoor(door);
		expect(access).toBe(TOKEN);
		expect([...storage.keys()]).toEqual([LAUNCH_ACCESS_KEY]);
		expect(to.origin).toBe(origin);
		expect(to.pathname).toBe("/");
		expect(to.searchParams.get("s")).toBe("sess-1");
		expect(to.hash).toBe("#activity");
	});

	it("lands on an item's sheet in its workspace page, and on the board for an unknown view", async () => {
		const { open } = await doorServer();
		const item = await followDoor(await open(`w=${WS}&view=board&item=B12`));
		expect(item.to.pathname).toBe(`/w/${WS}/`);
		expect(item.to.search).toBe("");
		expect(item.to.hash).toBe("#B12");
		expect(item.access).toBe(TOKEN);
		expect((await followDoor(await open("view=backlog"))).to.hash).toBe("#backlog");
		expect((await followDoor(await open("view=nope"))).to.hash).toBe("#board");
		expect((await followDoor(await open("item=B12%2Fedit"))).to.hash).toBe("#board");
	});

	it("still opens the page in a browser whose session storage is blocked, with the token in the fragment", async () => {
		const { open } = await doorServer();
		const { to, storage } = await followDoor(await open("s=sess-1&view=board&item=B12"), { blockedStorage: true });
		expect(storage.size).toBe(0);
		expect(to.pathname + to.search).toBe("/?s=sess-1");
		const fragment = new URLSearchParams(to.hash.slice(1));
		expect(fragment.get("access")).toBe(TOKEN);
		expect(fragment.get("view")).toBe("board");
		expect(fragment.get("item")).toBe("B12");
	});

	it("allows only its own inline script, by hash, and is never cached, framed or given a referrer", async () => {
		const { open } = await doorServer();
		const door = await open("view=board");
		expect(door.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(door.headers.get("cache-control")).toBe("no-store");
		expect(door.headers.get("referrer-policy")).toBe("no-referrer");
		expect(door.headers.get("x-content-type-options")).toBe("nosniff");
		const policy = new Map(
			door.headers
				.get("content-security-policy")!
				.split(";")
				.map((directive) => directive.trim().split(/\s+/))
				.map(([name, ...values]) => [name, values.join(" ")]),
		);
		const { script } = await followDoor(door);
		const hash = createHash("sha256").update(script).digest("base64");
		expect(policy.get("script-src")).toBe(`'sha256-${hash}'`);
		expect(policy.get("default-src")).toBe("'none'");
		expect(policy.get("base-uri")).toBe("'none'");
		expect(policy.get("form-action")).toBe("'none'");
		expect(policy.get("frame-ancestors")).toBe("'none'");
	});

	it("opens once: a used or made-up code is refused", async () => {
		const { open, codes } = await doorServer();
		const code = codes.issue();
		expect((await open("view=board", code)).status).toBe(200);
		expect((await open("view=board", code)).status).toBe(401);
		expect((await open("view=board", "nope")).status).toBe(401);
	});

	it("threads settings section into #settings?section=<area> and drops invalid sections", async () => {
		const { open } = await doorServer();
		const { to } = await followDoor(await open("s=sess-1&view=settings&section=routes"));
		expect(to.pathname + to.search + to.hash).toBe("/?s=sess-1#settings?section=routes");

		const blocked = await followDoor(await open("s=sess-1&view=settings&section=harness"), { blockedStorage: true });
		const fragment = new URLSearchParams(blocked.to.hash.slice(1));
		expect(fragment.get("view")).toBe("settings");
		expect(fragment.get("section")).toBe("harness");

		const nonSettings = await followDoor(await open("s=sess-1&view=board&section=routes"));
		expect(nonSettings.to.hash).toBe("#board");

		const badSection = await followDoor(await open("s=sess-1&view=settings&section=../evil"));
		expect(badSection.to.hash).toBe("#settings");
	});
});
