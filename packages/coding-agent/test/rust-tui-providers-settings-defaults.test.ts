import { applicationCommandFingerprint, TerminalSettingsCatalogSchema } from "@octocodeai/octocode-contracts";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { chooseProviderModels } from "../src/modes/rust-tui/host/provider-models-page.ts";
import type { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { listSettings, setSetting } from "../src/modes/rust-tui/settings.ts";
import { selectModel, selectThinking } from "../src/core/application/service/model-commands.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
	const env = await createBridgeRuntime();
	cleanups.push(env.cleanup);
	const bridge = { session: env.runtime.session, settingsChanged: () => {} } as unknown as Bridge;
	return { env, bridge, session: env.runtime.session };
}

describe("unset settings in /settings", () => {
	it("lists an unset string, number and enum as null and clears one back to unset", async () => {
		const { bridge } = await setup();
		const find = async (key: string) => (await listSettings(bridge)).settings.find((row) => row.key === key);
		expect(await find("defaultModel")).toMatchObject({ kind: "string", value: null });
		expect(await find("defaultThinkingLevel")).toMatchObject({ kind: "enum", value: null });
		expect(Value.Check(TerminalSettingsCatalogSchema, await listSettings(bridge))).toBe(true);
		await setSetting(bridge, "defaultModel", "faux-1");
		expect((await find("defaultModel"))?.value).toBe("faux-1");
		await setSetting(bridge, "defaultModel", null);
		expect((await find("defaultModel"))?.value).toBeNull();
	});
});

describe("saving a startup default from the model and effort pickers", () => {
	const identity = { id: "c1", sessionId: "s1" };
	it("tells a persisted switch from a plain one", () => {
		const plain = { ...identity, action: "setModel", provider: "p", modelId: "m" } as const;
		expect(applicationCommandFingerprint({ ...plain, persist: true })).not.toBe(applicationCommandFingerprint(plain));
		const level = { ...identity, action: "setThinking", level: "high" } as const;
		expect(applicationCommandFingerprint({ ...level, persist: true })).not.toBe(applicationCommandFingerprint(level));
	});

	it("passes persist and scope to the session", async () => {
		const calls: unknown[] = [];
		const session = {
			modelRuntime: { getAvailableSnapshot: () => [{ provider: "p", id: "m" }] },
			setModel: async (_model: unknown, options: unknown) => void calls.push(options),
			setThinkingLevel: (_level: unknown, options: unknown) => void calls.push(options),
		};
		await selectModel(session as never, "p", "m");
		await selectModel(session as never, "p", "m", { persist: true, scope: "project" });
		selectThinking(session as never, "high", { persist: true });
		expect(calls).toEqual([{}, { persist: true, scope: "project" }, { persist: true }]);
	});
});

describe("choosing a provider's models on a page", () => {
	it("toggles with Enter, saves a default with d and returns on Escape", async () => {
		const { session } = await setup();
		const id = session.modelRuntime.getAvailableSnapshot()[0]?.provider ?? "";
		const first = session.modelRuntime.getModels(id)[0]?.id ?? "";
		const answers = [{ id: first, key: undefined }, { id: first, key: "d" }, undefined];
		const titles: string[] = [];
		const statuses: string[] = [];
		await chooseProviderModels(
			{
				session,
				showSelector: () => {
					throw new Error("This screen is not drawn by the terminal UI.");
				},
				showManagePage: (view: { title: string }) => {
					titles.push(view.title);
					return Promise.resolve(answers.shift());
				},
				showStatus: (message: string) => void statuses.push(message),
				updateAvailableProviderCount: () => {},
				ui: { requestRender() {}, terminal: { rows: 24 } },
			},
			id,
			"Faux",
		);
		expect(titles).toEqual(["Faux — choose models", "Faux — choose models", "Faux — choose models"]);
		expect(session.settingsManager.getHiddenModels()[id]).toEqual([first]);
		expect(session.settingsManager.getDefaultModel()).toBe(first);
		expect(statuses).toHaveLength(2);
	});
});
