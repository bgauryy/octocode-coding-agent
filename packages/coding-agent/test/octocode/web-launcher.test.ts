import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { webLauncher } from "../../src/octocode/browser/launcher.ts";
import { fakeHost } from "./fake-host.ts";

const servers: http.Server[] = [];
afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

/** A page server that issues one-time codes to its token, as the session's own server does. */
async function codeServer(name: string): Promise<string> {
	let issued = 0;
	const server = http.createServer((req, res) => {
		const ok = req.method === "POST" && req.headers.authorization === `Bearer ${name}-token`;
		res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
		res.end(JSON.stringify(ok ? { code: `${name}${++issued}` } : { error: "no" }));
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it("revalidates a cached shared endpoint and replaces an unhealthy owner", async () => {
	const fake = fakeHost();
	const opened: string[] = [];
	const [one, two] = [await codeServer("one"), await codeServer("two")];
	const first = {
		url: `${one}/#access=one-token`,
		close: vi.fn(async () => undefined),
		validate: vi.fn(async () => false),
	};
	const second = {
		url: `${two}/#access=two-token`,
		close: vi.fn(async () => undefined),
		validate: vi.fn(async () => true),
	};
	const launch = webLauncher(fake.api, async (url) => {
		opened.push(url);
	});
	await launch("repo", async () => first, "activity");
	await launch("repo", async () => second, "activity");
	await launch("repo", async () => second, "activity");
	expect(opened).toEqual([
		`${one}/open/one1?view=activity`,
		`${two}/open/two1?view=activity`,
		`${two}/open/two2?view=activity`,
	]);
	expect(first.close).toHaveBeenCalledOnce();
	expect(second.close).not.toHaveBeenCalled();
});

it("refuses to open a server that issues no launch code, rather than put its token in the address", async () => {
	const opened: string[] = [];
	const origin = await codeServer("one");
	const launch = webLauncher(fakeHost().api, async (url) => void opened.push(url));
	const server = { url: `${origin}/#access=wrong-token`, close: async () => undefined };
	await expect(launch("repo", async () => server, "board")).rejects.toThrow();
	expect(opened).toEqual([]);
});
