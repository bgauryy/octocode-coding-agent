import { afterEach, describe, expect, it, vi } from "vitest";
import { getApplicationPort } from "../src/core/application/index.ts";
import { selectThinking } from "../src/core/application/service/model-commands.ts";
import { handleContextSize } from "../src/core/slash/context.ts";
import { parseDefaultFlags } from "../src/core/slash/default-flags.ts";
import { handleModelCommand, handleThinkingCommand } from "../src/core/slash/model.ts";
import type { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { contextPresets } from "../src/modes/rust-tui/host/context-window-picker.ts";
import { parseModelsArgs, saveModelsDefault } from "../src/modes/rust-tui/host/models-quick.ts";
import { openWebSection, splitCliFlag } from "../src/modes/rust-tui/host/web-section.ts";
import { runBuiltin } from "../src/modes/rust-tui/slash-table.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
	const env = await createBridgeRuntime();
	cleanups.push(env.cleanup);
	const session = env.runtime.session;
	const statuses: string[] = [];
	const errors: string[] = [];
	const host = {
		session,
		settingsManager: session.settingsManager,
		showStatus: (message: string) => void statuses.push(message),
		showWarning: vi.fn(),
		showError: (message: string) => void errors.push(message),
		modelChanged: vi.fn(),
		openModelPicker: vi.fn(),
		openThinkingPicker: vi.fn(),
		findExactModelMatch: vi.fn(),
		confirm: vi.fn(),
		select: vi.fn(),
		render: vi.fn(),
		warnAboutAnthropicSubscriptionAuth: vi.fn(),
	};
	return { session, host, statuses, errors };
}

describe("default flags", () => {
	it("reads --set-default, --local and --model, and --local or --model imply saving", () => {
		expect(parseDefaultFlags("high --default")).toEqual({
			persist: true,
			scope: "global",
			model: false,
			rest: ["high"],
		});
		expect(parseDefaultFlags("128k --project --model")).toMatchObject({ persist: true, scope: "project", model: true });
		expect(parseDefaultFlags("128k")).toMatchObject({ persist: false, rest: ["128k"] });
	});
});

describe("/effort defaults", () => {
	it("saves the current model's effort with --model and clears it with reset", async () => {
		const { session, host } = await setup();
		const model = session.model!;
		const level = session.getAvailableThinkingLevels().find((candidate) => candidate !== "off")!;
		await handleThinkingCommand(host, `${level} --set-default --model`);
		expect(session.settingsManager.getModelThinkingLevel(model.provider, model.id)).toBe(level);
		expect(session.settingsManager.getDefaultThinkingLevel()).toBeUndefined();
		await handleThinkingCommand(host, "reset --set-default --model");
		expect(session.settingsManager.getModelThinkingLevel(model.provider, model.id)).toBeUndefined();
	});

	it("refuses a project default in an untrusted folder and saves it once trusted", async () => {
		const { session, host, errors } = await setup();
		session.settingsManager.setProjectTrusted(false);
		const level = session.getAvailableThinkingLevels().find((candidate) => candidate !== "off")!;
		await handleThinkingCommand(host, `${level} --local`);
		expect(errors.at(-1)).toContain("not trusted");
		expect(session.settingsManager.getProjectSettings().defaultThinkingLevel).toBeUndefined();
		session.settingsManager.setProjectTrusted(true);
		await handleThinkingCommand(host, `${level} --set-default --local`);
		expect(session.settingsManager.getProjectSettings().defaultThinkingLevel).toBe(level);
		expect(session.settingsManager.getGlobalSettings().defaultThinkingLevel).toBeUndefined();
	});

	it("saves the level the chat runs at when no level is typed", async () => {
		const { session, host } = await setup();
		await handleThinkingCommand(host, "--set-default");
		expect(session.settingsManager.getDefaultThinkingLevel()).toBe(session.thinkingLevel);
	});

	it("setThinking commands save per scope: model, project (trusted only), global", async () => {
		const { session } = await setup();
		const model = session.model!;
		const level = session.getAvailableThinkingLevels().find((candidate) => candidate !== "off")!;
		selectThinking(session, level, { persist: true, scope: "model" });
		expect(session.settingsManager.getModelThinkingLevel(model.provider, model.id)).toBe(session.thinkingLevel);
		session.settingsManager.setProjectTrusted(false);
		expect(() => selectThinking(session, level, { persist: true, scope: "project" })).toThrow("not trusted");
		session.settingsManager.setProjectTrusted(true);
		selectThinking(session, level, { persist: true, scope: "project" });
		expect(session.settingsManager.getProjectSettings().defaultThinkingLevel).toBe(level);
		selectThinking(session, level, { persist: true });
		expect(session.settingsManager.getGlobalSettings().defaultThinkingLevel).toBe(level);
	});
});

describe("/context-window", () => {
	it("takes shorthand sizes for this chat and saves global, model and project defaults", async () => {
		const { session, host, statuses } = await setup();
		const model = session.model!;
		const capacity = getApplicationPort(session).invoke("getContextWindowLimit")!;
		expect(capacity).toBeGreaterThan(64_000);
		await handleContextSize(host, "32k", "context-window");
		expect(session.model?.contextWindow).toBe(32_000);

		await handleContextSize(host, "64k --set-default", "context-window");
		expect(session.settingsManager.getContextBudget()).toBe(64_000);
		// Saving a default drops this chat's own choice, so the chat follows the default at once.
		expect(session.model?.contextWindow).toBe(64_000);

		await handleContextSize(host, "full --set-default --model", "context-window");
		expect(session.settingsManager.getModelContextBudget(model.provider, model.id)).toBe("full");
		expect(session.model?.contextWindow).toBe(capacity);
		expect(statuses.at(-1)).toContain(`${model.provider}/${model.id}`);

		await handleContextSize(host, "auto --set-default --model", "context-window");
		expect(session.settingsManager.getModelContextBudget(model.provider, model.id)).toBeUndefined();
		expect(session.model?.contextWindow).toBe(64_000);

		session.settingsManager.setProjectTrusted(false);
		await expect(handleContextSize(host, "128k --local", "context-window")).rejects.toThrow("not trusted");
		session.settingsManager.setProjectTrusted(true);
		await handleContextSize(host, "128k --set-default --local", "context-window");
		expect(session.settingsManager.getProjectSettings().contextBudget).toBe(128_000);
	});

	it("refuses a saved default under 8,192 tokens and warns on an unknown size", async () => {
		const { host } = await setup();
		await expect(handleContextSize(host, "4k --set-default")).rejects.toThrow("at least 8,192");
		expect(await handleContextSize(host, "lots", "context-window")).toBe(true);
		expect(host.showWarning).toHaveBeenCalledWith(expect.stringContaining("/context-window"));
	});

	it("re-reads saved defaults in an idle session without a model switch", async () => {
		const { session } = await setup();
		const model = session.model!;
		session.settingsManager.setModelContextBudget(model.provider, model.id, 40_000);
		expect(session.reapplyContextBudget()).toBe(true);
		expect(session.model?.contextWindow).toBe(40_000);
	});

	it("offers presets below the capacity, then full and auto", () => {
		expect(contextPresets(250_000).map(([, word]) => word)).toEqual(["64k", "128k", "200k", "full", "auto"]);
	});
});

describe("/models with arguments", () => {
	it("reads the model and the scope", () => {
		expect(parseModelsArgs("opus --local")).toEqual({ scope: "project", reference: "opus" });
		expect(parseModelsArgs("--default")).toEqual({ scope: "global", reference: "" });
	});

	it("saves a named model as the global or project default and uses it", async () => {
		const { session } = await setup();
		const [, other] = session.modelRuntime.getAvailableSnapshot();
		if (!other) throw new Error("expected two faux models");
		const host = {
			session,
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
			updateAvailableProviderCount: vi.fn(),
		};
		await saveModelsDefault(host as never, `${other.provider}/${other.id}`);
		expect(session.settingsManager.getGlobalSettings()).toMatchObject({
			defaultProvider: other.provider,
			defaultModel: other.id,
		});
		expect(session.model?.id).toBe(other.id);
		session.settingsManager.setProjectTrusted(true);
		await saveModelsDefault(host as never, "--local");
		expect(session.settingsManager.getProjectSettings()).toMatchObject({
			defaultProvider: other.provider,
			defaultModel: other.id,
		});
		await expect(saveModelsDefault(host as never, "no-such-model-xyz")).rejects.toThrow("No model matches");
	});
});

describe("configuration commands open the Local Web", () => {
	function bridgeWith(web?: { argumentHint?: string; handler: (args: string) => Promise<void> }) {
		const ran: Promise<unknown>[] = [];
		const notices: string[] = [];
		const commands = web ? [{ name: "web", sourceInfo: { owner: "native" }, ...web }] : [];
		const bridge = {
			session: {
				featureHost: { getRegisteredCommands: () => commands, createCommandContext: () => ({}) },
			},
			run: (task: () => Promise<unknown>) => void ran.push(task()),
			notice: (message: string) => void notices.push(message),
			settingsChanged: vi.fn(),
		} as unknown as Bridge;
		return { bridge, ran, notices };
	}

	it("strips --cli", () => {
		expect(splitCliFlag("anthropic --cli")).toEqual({ cli: true, rest: "anthropic" });
	});

	it("opens a section only when /web serves settings, and reports a failure so the caller falls back", async () => {
		const handler = vi.fn(async () => {});
		expect(
			await openWebSection(bridgeWith({ argumentHint: "[backlogs|item <id>]", handler }).bridge, "providers"),
		).toBe(false);
		expect(handler).not.toHaveBeenCalled();
		expect(await openWebSection(bridgeWith().bridge, "providers")).toBe(false);
		const ok = bridgeWith({ argumentHint: "[backlogs|settings [section]]", handler });
		expect(await openWebSection(ok.bridge, "providers")).toBe(true);
		expect(handler).toHaveBeenCalledWith("settings providers", {});
		const failing = bridgeWith({
			argumentHint: "settings",
			handler: async () => {
				throw new Error("daemon down");
			},
		});
		expect(await openWebSection(failing.bridge, "settings")).toBe(false);
		expect(failing.notices.at(-1)).toContain("daemon down");
	});

	it("routes /providers, /settings and /modelsettings to their sections; --cli keeps the terminal", async () => {
		const handler = vi.fn(async (_args: string) => {});
		const { bridge, ran } = bridgeWith({ argumentHint: "[settings [section]]", handler });
		expect(await runBuiltin(bridge, "providers", "", "/providers")).toMatchObject({ kind: "ran" });
		expect(await runBuiltin(bridge, "settings", "", "/settings")).toMatchObject({ kind: "ran" });
		expect(await runBuiltin(bridge, "modelsettings", "", "/modelsettings")).toMatchObject({ kind: "ran" });
		await Promise.all(ran);
		expect(handler.mock.calls.map(([args]) => args)).toEqual([
			"settings providers",
			"settings settings",
			"settings routes",
		]);
		expect(await runBuiltin(bridge, "settings", "--cli", "/settings --cli")).toEqual({
			kind: "open",
			view: "settings",
		});
		expect(handler).toHaveBeenCalledTimes(3);
	});

	it("keeps /settings in the terminal without web settings", async () => {
		const { bridge } = bridgeWith();
		expect(await runBuiltin(bridge, "settings", "", "/settings")).toEqual({ kind: "open", view: "settings" });
	});
});

describe("/model defaults", () => {
	it("saves the current model as global or project default when only default flags are typed", async () => {
		const { session, host } = await setup();
		const model = session.model!;
		await handleModelCommand(host, "--set-default");
		expect(session.settingsManager.getGlobalSettings().defaultProvider).toBe(model.provider);
		expect(session.settingsManager.getGlobalSettings().defaultModel).toBe(model.id);

		session.settingsManager.setProjectTrusted(true);
		await handleModelCommand(host, "--local");
		expect(session.settingsManager.getProjectSettings().defaultProvider).toBe(model.provider);
		expect(session.settingsManager.getProjectSettings().defaultModel).toBe(model.id);
	});

	it("refuses --local in an untrusted folder before switching the chat", async () => {
		const { session, host, errors } = await setup();
		session.settingsManager.setProjectTrusted(false);
		const before = session.model;
		await handleModelCommand(host, `${before!.id} --local`);
		expect(errors.join("\n")).toContain("not trusted");
		expect(session.model).toBe(before);
	});
});
