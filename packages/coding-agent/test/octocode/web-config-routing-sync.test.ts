import { afterEach, describe, expect, it, vi } from "vitest";
import { DAEMON_ROUTES } from "@octocodeai/octocode-contracts/protocol";
import { registerMcpCommand } from "../../../mcp/src/command.ts";
import { registerSecurityCommand } from "../../src/octocode/guard/command.ts";
import { registerHarnessCommand } from "../../src/octocode/harness/command.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { registerModels } from "../../src/octocode/subagents/models-command.ts";
import { startAttachServer } from "../../src/octocode/web-daemon/attach-server.ts";
import { reloadAttachedSession } from "../../src/octocode/web-daemon/session-reload.ts";
import { startDaemonServer } from "../../src/octocode/web-daemon/server.ts";
import { parseWebArgs, WEB_SETTINGS_SECTIONS, webCommand } from "../../src/octocode/workspace/command.ts";
import { fakeHost } from "./fake-host.ts";
import { fakeSession, isolatedEnv } from "./web-daemon-fixture.ts";

const fakePage = {
	html: "<!doctype html><script></script>",
	scriptHash: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
	build: "test",
};

async function waitUntil(check: () => boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function uiContext(cwd = process.cwd()) {
	const notices: Array<{ text: string; level?: string }> = [];
	const ctx = {
		cwd,
		mode: "terminal-client" as const,
		hasUI: true,
		isIdle: () => true,
		model: { provider: "openai", id: "gpt-5", name: "GPT-5" },
		modelRegistry: {
			refresh: vi.fn(),
			getAll: () => [],
			getAvailable: () => [],
			hasConfiguredAuth: () => true,
		},
		ui: {
			notify: (text: string, level?: string) => notices.push({ text, level }),
			confirm: async () => true,
			select: async () => undefined,
			input: async () => undefined,
			custom: async () => undefined,
		},
	};
	return { ctx: ctx as never, notices };
}

describe("/web settings deep-linking", () => {
	it("parses settings/config/providers sections, exposes settings in argumentHint/argumentWords, and completes sections", async () => {
		expect(parseWebArgs("settings")).toEqual({ view: "settings" });
		expect(parseWebArgs("config")).toEqual({ view: "settings" });
		expect(parseWebArgs("providers")).toEqual({ view: "settings", section: "providers" });
		for (const section of WEB_SETTINGS_SECTIONS) {
			expect(parseWebArgs(`settings ${section}`)).toEqual({ view: "settings", section });
			expect(parseWebArgs(`config ${section.toUpperCase()}`)).toEqual({ view: "settings", section });
		}
		expect(parseWebArgs("settings unknown")).toBeUndefined();
		expect(parseWebArgs("settings routes extra")).toBeUndefined();

		const daemon = vi.fn().mockResolvedValue({ opened: true, idleMinutes: 10 });
		const cmd = webCommand(
			async () => "http://127.0.0.1:9999/",
			daemon,
			async () => undefined,
		);
		expect(cmd.argumentHint).toContain("settings");
		expect(cmd.argumentWords).toContain("settings");
		expect(cmd.complete?.("settings r")?.map((c) => c.value)).toEqual([
			"settings routes",
			"settings runners",
			"settings research",
		]);

		const { ctx } = uiContext();
		await cmd.handler("settings routes", ctx);
		expect(daemon).toHaveBeenCalledWith(ctx, "settings", undefined, "routes");
	});
});

describe("feature configuration commands route to Local Web with --cli fallback", () => {
	it("routes /harness, /plugins, and /hooks to Local Web by default and keeps --cli in CLI", async () => {
		const commands = new Subcommands();
		const webCalls: string[] = [];
		commands.add("web", {
			description: "web",
			handler: async (args) => {
				webCalls.push(args);
			},
		});
		const hooks = {
			status: () => [],
			report: vi.fn(() => "CLI hooks report"),
			setEnabled: vi.fn(() => "ok"),
			reload: vi.fn(() => ({ count: 0 })),
		};
		registerHarnessCommand(commands, hooks as never, fakeHost().api);
		const harness = commands.get("harness")!;

		const { ctx, notices } = uiContext();
		await harness.handler("", ctx);
		await harness.handler("hooks", ctx);
		await harness.handler("web", ctx);
		expect(webCalls).toEqual(["settings harness", "settings harness", "settings harness"]);

		await harness.handler("hooks --cli", ctx);
		expect(hooks.report).toHaveBeenCalledOnce();
		expect(notices.at(-1)?.text).toBe("CLI hooks report");
	});

	it("routes /security and /modelsettings to Local Web by default and honors --cli", async () => {
		const commands = new Subcommands();
		const webCalls: string[] = [];
		commands.add("web", {
			description: "web",
			handler: async (args) => {
				webCalls.push(args);
			},
		});
		registerSecurityCommand(commands);
		registerModels(commands, () => new Map());

		const { ctx, notices } = uiContext();
		await commands.get("security")!.handler("", ctx);
		await commands.get("security")!.handler("web", ctx);
		await commands.get("modelsettings")!.handler("", ctx);
		await commands.get("modelsettings")!.handler("web", ctx);
		expect(webCalls).toEqual(["settings security", "settings security", "settings routes", "settings routes"]);

		notices.length = 0;
		await commands.get("security")!.handler("--cli", ctx);
		expect(notices.length).toBeGreaterThan(0);

		notices.length = 0;
		await commands.get("modelsettings")!.handler("--cli", ctx);
		expect(webCalls).toHaveLength(4);
		expect(notices.length).toBeGreaterThan(0);
	});

	it("routes /mcp config and /mcp web via channel/callback, keeps --cli, and runs /mcp restart and /mcp stop in CLI", async () => {
		const listeners = new Map<string, Array<(payload: unknown) => void>>();
		const channels = {
			on: (channel: string, fn: (payload: unknown) => void) => {
				const list = listeners.get(channel) ?? [];
				list.push(fn);
				listeners.set(channel, list);
				return () => undefined;
			},
			emit: (channel: string, payload: unknown) => {
				for (const fn of listeners.get(channel) ?? []) fn(payload);
			},
		};
		const openedSections: string[] = [];
		channels.on("web:open-settings:request", (reply) => {
			if (typeof reply === "function") {
				reply(async (_ctx: unknown, section?: string) => {
					openedSections.push(section ?? "");
				});
			}
		});
		let registered: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
		const stopSpy = vi.fn(async () => undefined);
		const reconnectSpy = vi.fn(async () => undefined);
		const state = {
			api: {
				channels,
				commands: {
					register: (_name: string, cmd: typeof registered) => {
						registered = cmd;
					},
				},
			},
			session: { signal: new AbortController().signal },
			servers: [
				{
					entry: {
						name: "octocode",
						source: "global",
						configPath: "/tmp/mcp.json",
						config: { command: "npx" },
					},
					connection: {
						state: "connected",
						isStopped: false,
						tools: [{ name: "t1" }],
						abortOpening: vi.fn(),
						stop: stopSpy,
						reconnect: reconnectSpy,
					},
				},
			],
			configErrors: [],
			overridden: [],
			tools: new Map(),
			serverTools: new Map(),
			presentation: { forget: vi.fn() },
			findServer: (target: string) => (target === "octocode" ? state.servers[0] : undefined),
			exposeServerTools: vi.fn(),
			configLocations: () => ({
				globalWrite: "/tmp/mcp.json",
				projectWrite: "/tmp/proj-mcp.json",
				projectTrusted: true,
				files: [],
			}),
			emitChange: vi.fn(),
			openUrl: vi.fn(),
		};
		registerMcpCommand(state as never);

		const { ctx, notices } = uiContext();
		await registered!.handler("", ctx);
		expect(notices.at(-1)?.text).toContain("Configure in Local Web: /mcp config");

		await registered!.handler("config", ctx);
		await registered!.handler("web", ctx);
		expect(openedSections).toEqual(["mcp", "mcp"]);

		notices.length = 0;
		await registered!.handler("config --cli", ctx);
		expect(notices.at(-1)?.text).toContain("/tmp/mcp.json");

		await registered!.handler("restart octocode", ctx);
		expect(reconnectSpy).toHaveBeenCalledOnce();

		await registered!.handler("stop octocode", ctx);
		expect(stopSpy).toHaveBeenCalledOnce();
	});
});

describe("live config.changed broadcast and session hot-reload", () => {
	it("broadcasts config.changed to attached sessions after config mutations in web-daemon", async () => {
		const { env, dir } = isolatedEnv();
		cleanup.push(() => undefined);
		const repo = { key: `${dir}/.git`, name: "repo", root: dir };
		let reloaded = 0;
		const session = fakeSession("s-live");
		const endpoint = await startAttachServer(
			{
				sessionId: "s-live",
				cwd: dir,
				repo,
				workspace: session.workspace,
				configChanged: () => {
					reloaded += 1;
				},
			},
			env,
		);
		cleanup.push(() => endpoint.close());

		const snapshot = {
			version: 1,
			generatedAt: Date.now(),
			writable: true,
			keychainAvailable: false,
			providers: [],
			settings: [],
		};
		const daemon = await startDaemonServer({
			env,
			page: fakePage,
			onActivity: () => undefined,
			onDrain: () => undefined,
			config: async () => snapshot,
			writeSetting: async () => undefined,
			writeProvider: async () => undefined,
			writeHarness: async () => ({ items: [] }),
			writeRunners: async () => ({ runners: [] }),
			writeSecurity: async () => ({ items: [] }),
			writeTools: async () => ({ tools: [] }),
			writeResearch: async () => ({ entries: [] }),
		});
		cleanup.push(() => daemon.close());
		await waitUntil(() => daemon.registry.attached === 1);

		const origin = `http://127.0.0.1:${daemon.port}`;
		const headers = {
			authorization: `Bearer ${daemon.token}`,
			origin,
			"content-type": "application/json",
		};
		const post = (pathname: string, body: unknown) =>
			fetch(`${origin}${pathname}`, { method: "POST", headers, body: JSON.stringify(body) });

		expect(
			(await post(DAEMON_ROUTES.configSettings, { key: "defaultThinkingLevel", scope: "global", value: "high" }))
				.status,
		).toBe(200);
		await waitUntil(() => reloaded === 1);

		expect(
			(await post(DAEMON_ROUTES.configProviders, { action: "set-source", source: "pi", enabled: true })).status,
		).toBe(200);
		await waitUntil(() => reloaded === 2);

		expect((await post(DAEMON_ROUTES.configHarness, { id: "plugin:demo", on: true, scope: "global" })).status).toBe(
			200,
		);
		await waitUntil(() => reloaded === 3);

		expect((await post(DAEMON_ROUTES.configSecurity, { id: "hook:demo", action: "approve" })).status).toBe(200);
		await waitUntil(() => reloaded === 4);
	});

	it("reloadAttachedSession reloads settings, refreshes modelRuntime + visibility, reapplies context budget, and refreshes facts", async () => {
		const reloadSettings = vi.fn(async () => undefined);
		const refreshRuntime = vi.fn(async () => undefined);
		const setHiddenModels = vi.fn();
		const setDisabledProviders = vi.fn();
		const reapplyContextBudget = vi.fn(() => true);
		const refreshFacts = vi.fn();

		const targetSession = {
			settingsManager: {
				reload: reloadSettings,
				getHiddenModels: () => ({ openai: ["gpt-4"] }),
				getDisabledProviders: () => ["legacy"],
				getProviderSources: () => ({ pi: false }),
			},
			modelRuntime: {
				refresh: refreshRuntime,
				setHiddenModels,
				setDisabledProviders,
				clearSourceProviders: vi.fn(),
				registerProvider: vi.fn(),
			},
			reapplyContextBudget,
		};
		const host = fakeHost();
		const { ctx } = uiContext();
		await reloadAttachedSession(host.api, ctx, "sess-hot", {
			session: targetSession as never,
			refreshFacts,
		});

		expect(reloadSettings).toHaveBeenCalledOnce();
		expect(refreshRuntime).toHaveBeenCalled();
		expect(setHiddenModels).toHaveBeenCalledWith({ openai: ["gpt-4"] });
		expect(setDisabledProviders).toHaveBeenCalledWith(["legacy"]);
		expect(reapplyContextBudget).toHaveBeenCalledOnce();
		expect(refreshFacts).toHaveBeenCalledOnce();
	});
});
