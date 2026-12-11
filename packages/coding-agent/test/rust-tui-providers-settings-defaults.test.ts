import {
	type ApplicationEvent,
	applicationCommandFingerprint,
	TerminalSettingsCatalogSchema,
} from "@octocodeai/octocode-contracts";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseProviderModels } from "../src/modes/rust-tui/host/provider-models-page.ts";
import type { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { listSettings, setSetting } from "../src/modes/rust-tui/settings.ts";
import { createConfiguration } from "../src/configuration/index.ts";
import { handleThinkingCommand } from "../src/core/slash/model.ts";
import { startupModel } from "../src/core/application/service/model.ts";
import { parseArgs } from "../src/cli/args.ts";
import { buildSessionOptions } from "../src/main/session-options.ts";
import { getApplicationPort } from "../src/core/application/index.ts";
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
	it("toggles with Enter, unhides and marks default on d, refreshes live facts, and returns on Escape", async () => {
		const { session } = await setup();
		const port = getApplicationPort(session);
		const connection = port.connect({ sessionId: session.sessionId });
		const events: ApplicationEvent[] = [];
		const reading = (async () => {
			for await (const frame of connection) {
				if (frame.type === "event") events.push(frame.event);
			}
		})();
		const id = session.modelRuntime.getAvailableSnapshot()[0]?.provider ?? "";
		const first = session.modelRuntime.getModels(id)[0]?.id ?? "";
		const answers = [{ id: first, key: undefined }, { id: first, key: "d" }, undefined];
		const views: Array<{
			title: string;
			facts?: ReadonlyArray<{ label: string; value: string }>;
			sections: ReadonlyArray<{ rows: ReadonlyArray<{ id: string; detail?: string }> }>;
		}> = [];
		const statuses: string[] = [];
		await chooseProviderModels(
			{
				session,
				showSelector: () => {
					throw new Error("This screen is not drawn by the terminal UI.");
				},
				showManagePage: (view) => {
					views.push(view);
					return Promise.resolve(answers.shift());
				},
				showStatus: (message: string) => void statuses.push(message),
				updateAvailableProviderCount: () => port.refreshFacts(),
				ui: { requestRender() {}, terminal: { rows: 24 } },
			},
			id,
			"Faux",
		);
		await new Promise((resolve) => setTimeout(resolve, 15));
		connection.close();
		await reading;
		expect(views.map((view) => view.title)).toEqual([
			"Faux — choose models",
			"Faux — choose models",
			"Faux — choose models",
		]);
		// Pressing d on the hidden model turned it back on so new chats can use it.
		expect(session.settingsManager.getHiddenModels()[id]).toBeUndefined();
		expect(session.settingsManager.getDefaultModel()).toBe(first);
		// Third render reflects the newly saved default visibly in facts and on the row.
		expect(views[2]?.facts).toContainEqual({ label: "Default", value: `${id}/${first}` });
		expect(views[2]?.sections[0]?.rows.find((row) => row.id === first)?.detail).toContain("default");
		// Live application facts published the updated startupModel and default badge immediately for /model picker.
		const modelEvent = events
			.filter(
				(event): event is Extract<ApplicationEvent, { type: "session.models" }> => event.type === "session.models",
			)
			.at(-1);
		expect(modelEvent?.startupModel).toMatchObject({ provider: id, id: first });
		expect(modelEvent?.models.find((m) => m.provider === id && m.id === first)?.badges).toContain("default");
		expect(statuses).toHaveLength(2);
	});
});

describe("default provider with enabledModels shortcuts", () => {
	it("picks the saved default provider from scoped models when no specific default model is pinned", async () => {
		const { session } = await setup();
		const models = session.modelRuntime.getAvailableSnapshot();
		const [first, second] = models;
		if (!first || !second) throw new Error("expected at least two models in fixture");
		const fakeFirst = { ...first, provider: "alpha", id: "m1" };
		const fakeSecond = { ...second, provider: "beta", id: "m2" };
		await session.settingsManager.saveDefaultModelSelection("beta", undefined);
		const { options } = buildSessionOptions(
			parseArgs([]),
			[{ model: fakeFirst }, { model: fakeSecond }],
			false,
			session.modelRuntime,
			session.settingsManager,
		);
		expect(options.model).toBe(fakeSecond);
	});

	it("does not write a provider/undefined key to modelThinkingLevels when saving a provider-only default", async () => {
		const { session } = await setup();
		await session.settingsManager.saveDefaultModelSelection("beta", undefined, { thinkingLevel: "high" });
		expect(session.settingsManager.getGlobalSettings().modelThinkingLevels).toBeUndefined();
	});

	it("clears stale defaultModel when defaultProvider changes via settings configuration", async () => {
		const { session } = await setup();
		await session.settingsManager.saveDefaultModelSelection("alpha", "old-model");
		const catalog = createConfiguration({
			cwd: session.sessionManager.getCwd(),
			agentDir: session.sessionManager.getCwd(),
			settings: session.settingsManager,
			projectTrusted: true,
		});
		const result = await catalog.apply({ verb: "set", id: "defaultProvider", value: "beta", scope: "global" });
		expect(result.status).toBe("applied");
		if (result.status === "applied") expect(result.message).toContain("Cleared stale defaultModel (old-model)");
		expect(session.settingsManager.getDefaultProvider()).toBe("beta");
		expect(session.settingsManager.getDefaultModel()).toBeUndefined();
	});

	it("saves default effort via /effort --set-default and exposes it in startupModel", async () => {
		const { session } = await setup();
		const statuses: string[] = [];
		const host = {
			session,
			settingsManager: session.settingsManager,
			showStatus: (msg: string) => void statuses.push(msg),
			showWarning: vi.fn(),
			showError: vi.fn(),
			modelChanged: vi.fn(),
			openModelPicker: vi.fn(),
			openThinkingPicker: vi.fn(),
			findExactModelMatch: vi.fn(),
			confirm: vi.fn(),
			warnAboutAnthropicSubscriptionAuth: vi.fn(),
		};
		const levels = session.getAvailableThinkingLevels();
		const target = levels.find((level) => level !== "off") ?? levels[0];
		if (!target) throw new Error("expected at least one thinking level");
		await handleThinkingCommand(host as never, `${target} --set-default`);
		expect(session.settingsManager.getDefaultThinkingLevel()).toBe(target);
		expect(startupModel(session.settingsManager).thinkingLevel).toBe(target);
		expect(statuses.some((line) => line.includes(`Default thinking level: ${target}`))).toBe(true);
	});
});
