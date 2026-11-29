import { describe, expect, it, vi } from "vitest";
import { setupEditorSubmitHandler } from "../src/modes/interactive/interactive-mode/command-dispatch.ts";
import { partOfRow, partsSection } from "../src/modes/interactive/interactive-mode/provider-parts.ts";
import { createFakeHost } from "./interactive-mode-host.ts";

const nativeCatalog = (handler = vi.fn()) => ({
	name: "modelsettings",
	sourceInfo: { owner: "native", path: "<inline:octocode>" },
	handler,
});

function mode(commands: any[] = []) {
	const instance: any = {};
	Object.assign(instance, {
		defaultEditor: {},
		chatContainer: { addChild: vi.fn() },
		ui: { requestRender: vi.fn() },
		editor: { setText: vi.fn(), addToHistory: vi.fn() },
		showError: vi.fn(),
		showWarning: vi.fn(),
		flushPendingBashComponents: vi.fn(),
		showWorkingStatusIndicator: vi.fn(),
		handleProvidersCommand: vi.fn(),
		handleThinkingCommand: vi.fn(),
		handleModelCommand: vi.fn(),
		session: {
			isStreaming: false,
			featureHost: {
				getRegisteredCommands: () => commands,
				getCommand: () => undefined,
				createCommandContext: () => ({}),
				hasHandlers: () => false,
			},
		},
	});
	setupEditorSubmitHandler(createFakeHost(instance));
	return instance;
}

const opened = (instance: any) =>
	instance.handleProvidersCommand.mock.calls.map(([ref, options]: [unknown, any]) => ({
		ref,
		part: options?.part,
		native: options?.runNative !== undefined,
	}));

describe("Models and defaults rows", () => {
	const names = (hasNative: boolean) => partsSection(hasNative).rows.map((row) => row.name);

	it("lists the model and effort rows always, and the catalog rows only with the native command", () => {
		expect(partsSection(true).heading).toBe("Models and defaults");
		expect(names(false)).toEqual(["Switch model", "Models", "Model shortcuts", "Default effort"]);
		expect(names(true)).toEqual([
			"Switch model",
			"Models",
			"Model shortcuts",
			"Default effort",
			"Model catalog",
			"Credential check",
		]);
	});

	it("maps each row id to its part and ignores other rows", () => {
		const parts = partsSection(true).rows.map((row) => partOfRow(row.id));
		expect(parts).toEqual(["model", "models", "shortcuts", "effort", "catalog", "check"]);
		expect(partOfRow("provider:openai")).toBeUndefined();
	});
});

describe("commands open the matching part of /providers", () => {
	it("routes /models, /effort and the plain /providers, with native access only when the command exists", async () => {
		for (const [commands, native] of [
			[[nativeCatalog()], true],
			[[], false],
		] as const) {
			const instance = mode([...commands]);
			for (const text of ["/models", "/effort", "/providers", "/providers anthropic"])
				await instance.defaultEditor.onSubmit(text);
			expect(opened(instance)).toEqual([
				{ ref: undefined, part: "models", native },
				{ ref: undefined, part: "effort", native },
				{ ref: undefined, part: undefined, native },
				{ ref: "anthropic", part: undefined, native },
			]);
		}
	});

	it("keeps /effort <level> and /model out of /providers", async () => {
		const instance = mode();
		await instance.defaultEditor.onSubmit("/effort high");
		await instance.defaultEditor.onSubmit("/model");
		expect(instance.handleThinkingCommand).toHaveBeenCalledWith("high");
		expect(instance.handleModelCommand).toHaveBeenCalled();
		expect(instance.handleProvidersCommand).not.toHaveBeenCalled();
	});

	it("opens the catalog and credential check parts through the native command", async () => {
		const handler = vi.fn();
		const instance = mode([nativeCatalog(handler)]);
		instance.handleProvidersCommand.mockImplementation(async (_ref: unknown, options: any) => {
			await options.runNative("modelsettings", options.part === "check" ? "check" : "");
		});
		await instance.defaultEditor.onSubmit("/modelsettings");
		await instance.defaultEditor.onSubmit("/modelsettings check");
		expect(opened(instance).map((call: { part: string }) => call.part)).toEqual(["catalog", "check"]);
		expect(handler.mock.calls.map((call: string[]) => call[0])).toEqual(["", "check"]);
	});

	it("warns instead of opening the home page when /modelsettings has no native command", async () => {
		const instance = mode();
		await instance.defaultEditor.onSubmit("/modelsettings");
		await instance.defaultEditor.onSubmit("/modelsettings check");
		expect(instance.handleProvidersCommand).not.toHaveBeenCalled();
		expect(instance.showWarning.mock.calls).toEqual([
			["The model catalog requires native features."],
			["The model catalog requires native features."],
		]);
	});

	it("rejects other /modelsettings arguments", async () => {
		const instance = mode([nativeCatalog()]);
		await instance.defaultEditor.onSubmit("/modelsettings nope");
		expect(instance.showWarning).toHaveBeenCalledWith("Usage: /modelsettings [check]");
		expect(instance.handleProvidersCommand).not.toHaveBeenCalled();
	});
});
