import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, InMemoryModelsStore, type Model } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applicationModels } from "../src/core/application/service/model.ts";
import { type ModelCommandSession, selectModel } from "../src/core/application/service/model-commands.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

/** Models one step from use: their provider is turned off, or has no key yet. */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(options: { disabled?: string[]; hidden?: Record<string, string[]> } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "provider-off-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const provider = (id: string, apiKey?: string) => ({
		baseUrl: "https://models.example.com/v1",
		api: "openai-completions",
		...(apiKey ? { apiKey } : {}),
		models: [{ id: `${id}-m1` }, { id: `${id}-m2` }],
	});
	const modelsPath = join(dir, "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({ providers: { keyed: provider("keyed", "example-value"), bare: provider("bare") } }),
	);
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath,
		modelsStore: new InMemoryModelsStore(),
		liveReload: false,
	});
	cleanups.push(() => runtime.dispose());
	const settingsManager = SettingsManager.inMemory();
	const disabled = options.disabled ?? [];
	settingsManager.setDisabledProviders(disabled);
	runtime.setDisabledProviders(disabled);
	if (options.hidden) runtime.setHiddenModels(options.hidden);
	const picked: string[] = [];
	const session = {
		modelRuntime: runtime,
		settingsManager,
		setModel: async (model: Model<Api>) => void picked.push(`${model.provider}/${model.id}`),
	} as unknown as ModelCommandSession;
	const badges = () =>
		Object.fromEntries(
			(applicationModels({ modelRuntime: runtime }) ?? [])
				.filter((model) => model.provider === "keyed" || model.provider === "bare")
				.map((model) => [model.id, model.badges ?? []]),
		);
	return { runtime, settingsManager, session, picked, badges };
}

describe("picking a model whose provider is not ready", () => {
	it("turns a provider that is off on, in the settings and the session, and switches", async () => {
		const { runtime, settingsManager, session, picked } = await setup({ disabled: ["keyed", "other"] });
		await selectModel(session, "keyed", "keyed-m1");
		expect(picked).toEqual(["keyed/keyed-m1"]);
		expect(settingsManager.getDisabledProviders()).toEqual(["other"]);
		expect(runtime.isProviderDisabled("keyed")).toBe(false);
	});

	it("says a provider without a key needs one, and leaves it off", async () => {
		const { settingsManager, session, picked } = await setup({ disabled: ["bare"] });
		await expect(selectModel(session, "bare", "bare-m1")).rejects.toThrow(/"bare" needs credentials/);
		expect(picked).toEqual([]);
		expect(settingsManager.getDisabledProviders()).toEqual(["bare"]);
	});

	it("does not switch to a model the user hid", async () => {
		const { session, picked } = await setup({ hidden: { keyed: ["keyed-m2"] } });
		await expect(selectModel(session, "keyed", "keyed-m2")).rejects.toThrow(/Model not found/);
		expect(picked).toEqual([]);
	});
});

describe("the web model picker", () => {
	it("marks models that need a key, and none that is ready", async () => {
		const { badges } = await setup();
		expect(badges()).toEqual({ "keyed-m1": [], "keyed-m2": [], "bare-m1": ["needs-key"], "bare-m2": ["needs-key"] });
	});

	it("marks models of a provider that is off, and leaves out a hidden one", async () => {
		const { badges } = await setup({ disabled: ["keyed"], hidden: { keyed: ["keyed-m2"] } });
		expect(badges()).toEqual({ "keyed-m1": ["off"], "bare-m1": ["needs-key"], "bare-m2": ["needs-key"] });
	});
});
