import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import { restoreUnreadInput } from "../src/core/runtime-agent/restore.ts";
import { GLOBAL_ONLY_SETTINGS } from "../src/core/settings-manager/global-only.ts";
import { SettingsManager, type SettingsStorage } from "../src/core/settings-manager.ts";
import { deferSettingsWrites } from "../src/core/settings-manager/storage-deferred.ts";

/** A global settings file whose deferred commits settle only when the test says so. */
function controlledStorage() {
	let file: string | undefined = "{}";
	const commits: Array<{ ok: () => void; fail: (error: Error) => void; content: string }> = [];
	const storage: SettingsStorage = {
		withLock(_scope, fn) {
			const next = fn(file);
			if (next !== undefined) file = next;
		},
		withLockDeferred(_scope, fn) {
			const content = fn(file) ?? file!;
			return new Promise<void>((resolve, reject) => {
				commits.push({
					content,
					ok: () => {
						file = content;
						resolve();
					},
					fail: reject,
				});
			});
		},
	};
	return { storage, commits, read: () => JSON.parse(file ?? "{}") as Record<string, unknown> };
}

describe("settings persistence keeps changes made during a write", () => {
	it("setModelThinkingLevel writes only its own key", async () => {
		const { storage, read } = controlledStorage();
		const settings = SettingsManager.fromStorage(storage);
		storage.withLock("global", () => JSON.stringify({ modelThinkingLevels: { "a/b": "low" } }));
		settings.setModelThinkingLevel("x", "y", "high");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(read().modelThinkingLevels).toEqual({ "a/b": "low", "x/y": "high" });
	});

	it("a finished write does not clear a key marked after it was snapshotted", async () => {
		deferSettingsWrites();
		const { storage, commits, read } = controlledStorage();
		const settings = SettingsManager.fromStorage(storage);
		settings.setDefaultThinkingLevel("high");
		settings.setTheme("light");
		commits[0].ok();
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The second write fails: the theme must stay dirty for the next save.
		commits[1].fail(new Error("disk full"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		settings.setHideThinkingBlock(true);
		commits[2].ok();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(read()).toMatchObject({ defaultThinkingLevel: "high", theme: "light", hideThinkingBlock: true });
	});
});

describe("global-only provider settings", () => {
	it("lists disabledProviders and providerSources", () => {
		expect(GLOBAL_ONLY_SETTINGS).toEqual(expect.arrayContaining(["disabledProviders", "providerSources"]));
	});
});

describe("restoreUnreadInput", () => {
	it("matches a message whose undefined fields the JSON boundary dropped", () => {
		const own = { role: "user", content: "hi", timestamp: 1, extra: undefined } as unknown as AgentMessage;
		const back = { role: "user", content: "hi", timestamp: 1 } as unknown as AgentMessage;
		const restored: AgentMessage[][] = [];
		const run = {
			config: { restoreQueuedMessages: (_kind: string, messages: AgentMessage[]) => restored.push(messages) },
			pending: { kind: "steer", messages: [own] },
			staged: undefined,
			unreadSteering: [back],
			unreadFollowUps: [],
		};
		restoreUnreadInput(run as never);
		expect(restored).toHaveLength(1);
		expect(restored[0]).toEqual([own]);
		expect(restored[0][0]).toBe(own);
	});
});
