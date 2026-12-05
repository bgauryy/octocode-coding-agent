import { beforeAll } from "vitest";

/**
 * The app's composition root (`main/native-features.ts`) registers the run host parent when it loads. Tests that start
 * a run host without importing it get the same parent: the first use imports the composition root, whose import
 * replaces this loader with the real one. A setup file's own imports are not the test file's module instances, so the
 * registration runs in a hook, against the module the test file loads.
 */
export function registerTestRunHostParent(): void {
	beforeAll(async () => {
		const { defaultRunHostParent, registerDefaultRunHostParent } = await import(
			"../../src/octocode/subagents/run-host/default-parent.ts"
		);
		registerDefaultRunHostParent(async () => {
			await import("../../src/main/native-features.ts");
			return defaultRunHostParent();
		});
	});
}
