import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { openAgentDb } from "../../src/storage/database.ts";
import type { BacklogWeb } from "../../src/octocode/backlog/context.ts";
import { appWindowArgs } from "../../src/octocode/browser/app-window.ts";
import { webLauncher } from "../../src/octocode/browser/launcher.ts";
import { startWorkspaceWeb } from "../../src/octocode/workspace/server.ts";
import { fixtureBacklog } from "./backlog-fixture.ts";
import { fakeHost } from "./fake-host.ts";
import { followDoor } from "./launch-door-helper.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

async function fallbackServer(): Promise<{ web: BacklogWeb; token: string }> {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-fallback-launch-"));
	const db = openAgentDb(path.join(directory, "db"));
	const web = await startWorkspaceWeb({
		store: fixtureBacklog(() => db, "repo"),
		actor: { id: "s1" },
		session: "s1",
		repoName: "repo",
		repoRoot: directory,
	});
	cleanup.push(() => {
		db.close();
		fs.rmSync(directory, { recursive: true, force: true });
	});
	cleanup.push(() => web.close());
	return { web, token: new URLSearchParams(new URL(web.url).hash.slice(1)).get("access")! };
}

/** A browser launcher that keeps the argument vector each window would start with, as `/proc/<pid>/cmdline` shows it. */
function recordingBrowser() {
	const argv: string[][] = [];
	return { argv, open: async (url: string) => void argv.push(appWindowArgs(url, "/tmp/octocode-app-test", "linux")) };
}

it("starts the fallback page's browser with a one-time code in its argv, never the server's token", async () => {
	const { web, token } = await fallbackServer();
	const browser = recordingBrowser();
	const launch = webLauncher(fakeHost().api, browser.open);
	await launch("repo:s1", async () => web, "activity");
	await launch("repo:s1", async () => web, "board", "B12");
	expect(browser.argv).toHaveLength(2);
	for (const args of browser.argv) expect(args.join(" ")).not.toContain(token);
	const [first, second] = browser.argv.map((args) => args[0].slice("--app=".length));
	expect(first).not.toBe(second);
	// The code opens the page once and hands it the token; the same address afterwards is refused.
	const door = await fetch(first, { redirect: "manual" });
	expect(door.status).toBe(200);
	const { to, access } = await followDoor(door);
	expect(access).toBe(token);
	expect(to.origin).toBe(new URL(web.url).origin);
	expect(to.href).not.toContain(token);
	expect(to.hash).toBe("#activity");
	expect((await fetch(first, { redirect: "manual" })).status).toBe(401);
});

it("issues launch codes only to a holder of the server's token", async () => {
	const { web, token } = await fallbackServer();
	const route = new URL("/api/admin/launch-code", web.url).href;
	expect((await fetch(route, { method: "POST" })).status).toBe(401);
	expect((await fetch(route, { method: "POST", headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
	const issued = await fetch(route, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
	expect(issued.status).toBe(200);
	const { code } = (await issued.json()) as { code: string };
	expect(code).not.toContain(token);
	expect((await fetch(new URL(`/open/${code}`, web.url), { redirect: "manual" })).status).toBeLessThan(400);
});
