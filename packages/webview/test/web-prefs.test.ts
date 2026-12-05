import { afterEach, expect, it, vi } from "vitest";
import {
	readWebPrefs,
	togglePinned,
	withRecent,
	writeWebPrefs,
	type WebWorkspacesPrefs,
} from "../src/app/live/web-prefs.ts";

afterEach(() => vi.unstubAllGlobals());

const ids = (count: number, from = 0) => Array.from({ length: count }, (_, index) => `ws-${from + index}`);

function host(body: unknown) {
	const fetch = vi.fn(async (_url: string, _options?: RequestInit) => ({
		ok: true,
		status: 200,
		json: async () => body,
	}));
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

it("reads remembered workspaces, and none from a host that keeps none", async () => {
	host({ sound: true, theme: "dark", workspaces: { recent: ["a", "b", "a", 3], pinned: ["c"] } });
	expect(await readWebPrefs("token")).toEqual({
		sound: true,
		theme: "dark",
		workspaces: { recent: ["a", "b"], pinned: ["c"] },
	});
	host({ sound: false });
	expect((await readWebPrefs("token")).workspaces).toEqual({ recent: [], pinned: [] });
});

it("cancels a preference read when its workspace load is superseded", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(
			(_url: string, options: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				}),
		),
	);
	const controller = new AbortController();
	const pending = readWebPrefs("token", controller.signal);
	const reason = new Error("Workspace changed");
	controller.abort(reason);
	await expect(pending).rejects.toBe(reason);
});

it("puts a switched-to workspace first in recent, once, keeping at most 8", () => {
	const start: WebWorkspacesPrefs = { recent: ids(8), pinned: ["p"] };
	expect(withRecent(start, "ws-3")).toEqual({ recent: ["ws-3", ...ids(3), ...ids(4, 4)], pinned: ["p"] });
	expect(withRecent(start, "new").recent).toEqual(["new", ...ids(7)]);
});

it("pins and unpins a workspace, keeping at most 20 pinned", () => {
	const start: WebWorkspacesPrefs = { recent: [], pinned: ids(20) };
	expect(togglePinned(start, "ws-4").pinned).toEqual([...ids(4), ...ids(15, 5)]);
	expect(togglePinned(start, "new").pinned).toEqual(["new", ...ids(19)]);
});

it("saves only the workspace lists it is given", async () => {
	const fetch = host({ sound: false, theme: "system", workspaces: { recent: ["a"], pinned: [] } });
	await writeWebPrefs("token", { workspaces: { recent: ["a"] } });
	expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ workspaces: { recent: ["a"] } });
});
