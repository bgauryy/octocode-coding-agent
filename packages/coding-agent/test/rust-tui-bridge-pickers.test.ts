import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TerminalTreeDataSchema } from "@octocodeai/octocode-contracts";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import type { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { SessionPickers } from "../src/modes/rust-tui/pick-session.ts";
import { runRpc } from "../src/modes/rust-tui/rpc.ts";
import { listSettings, listThemes, setSetting, setTheme } from "../src/modes/rust-tui/settings.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * The host services of the client's dialogs and pickers: the settings catalog at a scope with the bounds its inputs
 * check, and the light/dark theme pair, against a real runtime. The bridge is the part of `Bridge` these services use.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
	const env = await createBridgeRuntime();
	cleanups.push(env.cleanup);
	const { settingsManager } = env.runtime.session;
	const calls = { changed: 0, themes: [] as Array<{ name: string; save: boolean }> };
	const bridge = {
		session: env.runtime.session,
		settingsChanged: () => {
			calls.changed++;
		},
		setTheme: (name: string, save: boolean) => {
			calls.themes.push({ name, save });
			if (save) settingsManager.setTheme(name);
			return { success: true };
		},
	} as unknown as Bridge;
	return { env, bridge, calls, settingsManager };
}

const row = async (bridge: Bridge, key: string, scope?: "global" | "project") =>
	(await listSettings(bridge, scope)).settings.find((setting) => setting.key === key);

describe("the settings catalog for the client", () => {
	it("sends the bounds of a number setting so the input can refuse a bad value", async () => {
		const { bridge } = await setup();
		expect(await row(bridge, "requestsPerMinute")).toMatchObject({ kind: "number", minimum: 0, integer: true });
	});

	it("lists and writes one scope at a time", async () => {
		const { bridge, env } = await setup();
		env.runtime.session.settingsManager.setProjectTrusted(true);
		await setSetting(bridge, "autocompleteMaxVisible", 7, "project");
		// The project file holds 7; the user's file still holds nothing, so it shows the merged value.
		expect((await row(bridge, "autocompleteMaxVisible", "project"))?.value).toBe(7);
		await setSetting(bridge, "autocompleteMaxVisible", 3);
		expect((await row(bridge, "autocompleteMaxVisible", "global"))?.value).toBe(3);
		expect((await row(bridge, "autocompleteMaxVisible", "project"))?.value).toBe(7);
	});

	it("lists a structured setting as its JSON text", async () => {
		const { bridge } = await setup();
		expect(await row(bridge, "retry.fallbackModels")).toMatchObject({ kind: "json", value: "[]" });
		await setSetting(bridge, "retry.fallbackModels", ["faux/faux-1"]);
		const listed = await row(bridge, "retry.fallbackModels");
		expect(listed).toMatchObject({ kind: "json", section: "retry" });
		expect(JSON.parse(String(listed?.value))).toEqual(["faux/faux-1"]);
	});

	it("refuses a project write in a folder that is not trusted", async () => {
		const { bridge, env } = await setup();
		env.runtime.session.settingsManager.setProjectTrusted(false);
		await expect(setSetting(bridge, "autocompleteMaxVisible", 7, "project")).rejects.toThrow(/not trusted/);
	});
});

describe("the theme pair", () => {
	it("saves the light/dark pair and applies the half that fits the terminal", async () => {
		const { bridge, calls, settingsManager } = await setup();
		setTheme(bridge, "light", false, { lightTheme: "light", darkTheme: "dark" });
		expect(calls.themes).toEqual([{ name: "light", save: true }]);
		expect(settingsManager.getThemeSetting()).toBe("light/dark");
		expect(listThemes(bridge).auto).toEqual({ lightTheme: "light", darkTheme: "dark" });
	});

	it("refuses a pair with an unknown theme or an applied theme outside the pair", async () => {
		const { bridge, calls } = await setup();
		expect(() => setTheme(bridge, "light", false, { lightTheme: "light", darkTheme: "nope" })).toThrow(/Unknown theme/);
		expect(() => setTheme(bridge, "dark", false, { lightTheme: "light", darkTheme: "light" })).toThrow(/neither/);
		expect(calls.themes).toEqual([]);
	});

	it("previews a pair without saving it", async () => {
		const { bridge, calls, settingsManager } = await setup();
		const before = settingsManager.getThemeSetting();
		setTheme(bridge, "dark", true, { lightTheme: "light", darkTheme: "dark" });
		expect(calls.themes).toEqual([{ name: "dark", save: false }]);
		expect(settingsManager.getThemeSetting()).toBe(before);
	});
});

describe("renaming a session from the picker", () => {
	const listed = async (picker: SessionPickers, id: string, manager: SessionManager) => {
		const infos = await SessionManager.list(manager.getCwd(), manager.getSessionDir());
		(picker as unknown as { open: Map<string, unknown> }).open.set(id, {
			options: {},
			known: new Map(infos.map((info) => [info.path, info])),
			controller: new AbortController(),
			checkouts: new Map(),
		});
		return infos;
	};

	/** A second session in the same folder: the user's `prompt`, then the assistant's `reply`. */
	const otherSession = (manager: SessionManager, prompt: string, reply: string) => {
		const other = SessionManager.create(manager.getCwd(), manager.getSessionDir());
		other.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
		other.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: reply }],
			api: "faux",
			provider: "faux",
			model: "faux-1",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		return other;
	};

	/**
	 * Waits until the session's file holds `text`. A record is held in memory and written by a retry when another writer has
	 * the session lock, so under load a listing made at once can read a file that lacks the last message.
	 */
	const onDisk = async (session: SessionManager, text: string) => {
		const file = session.getSessionFile() ?? "";
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			if (existsSync(file) && readFileSync(file, "utf8").includes(text)) return;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		throw new Error(`${file} never held ${text}`);
	};

	it("marks the rows a search matches only in their messages, and names each folder's checkout", async () => {
		const { env } = await setup();
		const manager = env.runtime.session.sessionManager;
		mkdirSync(join(manager.getCwd(), ".git"), { recursive: true });
		// Search is fuzzy over the id and folder too, both random here: only letters neither can hold keep the match in the text.
		const other = otherSession(manager, "hello there", "the größe loop is fixed now");
		await onDisk(other, "the größe loop is fixed now");
		const picker = new SessionPickers({} as never, () => manager);
		await listed(picker, "p1", manager);
		const id = other.getSessionId();
		const search = async (query: string) => (await picker.list({ picker: "p1", scope: "current", query })).extras;
		expect((await search("größe loop"))?.[id]).toEqual({ worktree: "main", matchedTranscript: true });
		// A query its first prompt matches is no transcript-only match.
		expect((await search("hello"))?.[id]).toEqual({ worktree: "main" });
		expect((await picker.list({ picker: "p1", scope: "current" })).extras?.[id]).toEqual({ worktree: "main" });
	});

	it("names another session by appending to its file, and answers the renamed row", async () => {
		const { env } = await setup();
		const manager = env.runtime.session.sessionManager;
		const other = SessionManager.create(manager.getCwd(), manager.getSessionDir());
		other.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		other.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			api: "faux",
			provider: "faux",
			model: "faux-1",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const named: string[] = [];
		const picker = new SessionPickers(
			{} as never,
			() => manager,
			(name) => named.push(name),
		);
		const infos = await listed(picker, "p1", manager);
		const target = infos.find((info) => info.path === other.getSessionFile());
		expect(target).toBeDefined();
		const renamed = await picker.rename({ picker: "p1", path: other.getSessionFile() ?? "", name: "  my\nname " });
		expect(renamed).toMatchObject({ path: other.getSessionFile(), name: "my name" });
		expect(named).toEqual([]);
		expect((await SessionManager.openAsync(other.getSessionFile() ?? "")).getSessionName()).toBe("my name");
	});

	it("refuses an empty name and a session the picker never listed", async () => {
		const { env } = await setup();
		const manager = env.runtime.session.sessionManager;
		const picker = new SessionPickers({} as never, () => manager);
		await listed(picker, "p1", manager);
		await expect(picker.rename({ picker: "p1", path: "/nowhere.jsonl", name: "x" })).rejects.toThrow(/not listed/);
		await expect(picker.rename({ picker: "gone", path: "/nowhere.jsonl", name: "x" })).rejects.toThrow(
			/no longer open/,
		);
	});
});

describe("the session tree for the client", () => {
	/** How deeply `value` nests objects and arrays. */
	const depth = (value: unknown): number => {
		let max = 0;
		const stack: Array<[unknown, number]> = [[value, 0]];
		while (stack.length > 0) {
			const [item, level] = stack.pop()!;
			if (item === null || typeof item !== "object") continue;
			max = Math.max(max, level + 1);
			for (const child of Object.values(item)) stack.push([child, level + 1]);
		}
		return max;
	};

	it("sends a long session's tree as flat nodes, each naming its parent, so its JSON stays shallow", async () => {
		const { env } = await setup();
		const { sessionManager } = env.runtime.session;
		for (let turn = 0; turn < 200; turn++) {
			sessionManager.appendMessage({ role: "user", content: `question ${turn}`, timestamp: turn });
			sessionManager.appendMessage(fauxReply(`answer ${turn}`));
		}
		const data = (await runRpc(env.runtime, () => env.runtime.session, "t1", { type: "get_tree" })) as {
			nodes: Array<{ entry: { id: string; parentId: string | null }; parent: number | null; children?: unknown }>;
			leafId: string;
			tree?: unknown;
		};
		expect(data.tree).toBeUndefined();
		expect(Value.Check(TerminalTreeDataSchema, data)).toBe(true);
		expect(data.nodes.length).toBeGreaterThanOrEqual(400);
		expect(depth(data)).toBeLessThan(12);
		expect(data.nodes.at(-1)?.entry.id).toBe(data.leafId);
		for (const [index, node] of data.nodes.entries()) {
			expect(node.children).toBeUndefined();
			// Preorder: a parent comes before its children, and it is the entry the child's parentId names.
			if (node.parent === null) continue;
			expect(node.parent).toBeLessThan(index);
			expect(data.nodes[node.parent]?.entry.id).toBe(node.entry.parentId);
		}
	});
});
