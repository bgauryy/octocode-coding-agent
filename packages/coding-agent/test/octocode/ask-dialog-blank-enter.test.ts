import { describe, expect, it } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { showAskDialog } from "../../src/octocode/ask/dialog.ts";
import { text } from "../../src/octocode/ask/question.ts";
import { fakeCtx, theme } from "./fake-host.ts";

type Dialog = { render(width: number): string[]; handleInput(data: string): void; focused: boolean };

describe("ask dialog free-text question", () => {
	it("stays in typing mode after a blank Enter so the next keys are typed", async () => {
		const frames: string[] = [];
		const ctx = fakeCtx({
			cwd: process.cwd(),
			ui: {
				custom: (factory) =>
					new Promise((resolve) => {
						const tui = { requestRender: () => undefined, terminal: { rows: 40, columns: 100 } };
						const dialog = factory(tui, theme, new KeybindingsManager(), resolve) as Dialog;
						dialog.focused = true;
						for (const key of ["\r", "  ", "\r", "e", "u", "\r"]) {
							dialog.handleInput(key);
							frames.push(dialog.render(80).join("\n"));
						}
					}),
			},
		});

		const replies = await showAskDialog(ctx, [text("region", "Which region?")]);

		expect(frames[0]).toContain("Type an answer, then press Enter");
		expect(frames[3]).not.toContain("Type an answer, then press Enter");
		expect(replies).toMatchObject([{ id: "region", text: "eu" }]);
	});
});
