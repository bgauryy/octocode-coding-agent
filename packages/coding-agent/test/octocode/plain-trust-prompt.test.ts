import { describe, expect, it } from "vitest";
import { confirmWorktreeTrust, showFolderTrustPrompt } from "../../src/cli/trust-prompt.ts";
import type { PromptIO } from "../../src/cli/plain-prompt.ts";
import type { SettingsManager } from "../../src/core/settings-manager.ts";

function script(answers: Array<string | undefined>): PromptIO & { out: string[] } {
	const out: string[] = [];
	return { out, print: (text) => void out.push(text), ask: async () => answers.shift() };
}
const settings = {} as SettingsManager;
const input = { path: "/w/app", parent: "/w", projectFiles: ["AGENTS.md"] };

describe("startup trust questions in the plain terminal", () => {
	it("asks the folder question with the project file names and returns the chosen row", async () => {
		const io = script(["2"]);
		await expect(showFolderTrustPrompt(settings, input, io)).resolves.toBe("folder");
		const shown = io.out.join("\n");
		expect(shown).toContain("Do you trust this folder?");
		expect(shown).toContain("/w/app");
		expect(shown).toContain("Found here: AGENTS.md");
		expect(shown).toContain("Trust parent w");
	});

	it("grants nothing on a bare Enter, on q or on a closed terminal", async () => {
		await expect(showFolderTrustPrompt(settings, input, script([""]))).resolves.toBe("not-now");
		await expect(showFolderTrustPrompt(settings, input, script(["q"]))).resolves.toBe("not-now");
		await expect(showFolderTrustPrompt(settings, input, script([undefined]))).resolves.toBe("not-now");
	});

	it("records a refusal when asked", async () => {
		await expect(showFolderTrustPrompt(settings, { path: "/w/app", projectFiles: [] }, script(["3"]))).resolves.toBe(
			"refuse",
		);
	});

	it("asks the worktree question: No is the default", async () => {
		const wt = { path: "/w/wt", from: "/w/app" };
		await expect(confirmWorktreeTrust(settings, wt, script([""]))).resolves.toBe(false);
		await expect(confirmWorktreeTrust(settings, wt, script(["2"]))).resolves.toBe(true);
		await expect(confirmWorktreeTrust(settings, wt, script([undefined]))).resolves.toBe(false);
	});
});
