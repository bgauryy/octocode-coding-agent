import { beforeEach, describe, expect, it, vi } from "vitest";

describe("default run host parent", () => {
	beforeEach(() => vi.resetModules());

	it("refuses to answer before a composition root registered one", async () => {
		const { defaultRunHostParent } = await import("../../src/octocode/subagents/run-host/default-parent.ts");
		await expect(defaultRunHostParent()).rejects.toThrow(/No run host parent is registered/);
	});

	it("carries the native feature set once main/native-features.ts is loaded, with no main entry", async () => {
		const { defaultRunHostParent } = await import("../../src/octocode/subagents/run-host/default-parent.ts");
		const { NATIVE_FEATURES } = await import("../../src/main/native-features.ts");
		const parent = await defaultRunHostParent();
		expect(parent.nativeFeatures).toBe(NATIVE_FEATURES);
		expect(parent.nativeFeatures.native?.id).toBe("octocode");
		expect(typeof parent.headless.createRuntime).toBe("function");
	});
});
