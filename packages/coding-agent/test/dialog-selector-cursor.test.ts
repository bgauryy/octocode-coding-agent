import { CURSOR_MARKER } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { DialogSelectorComponent } from "../src/modes/rust-tui/host/components/dialog-selector.ts";
import { initTheme } from "../src/theme/theme.ts";

describe("dialog selector message draft", () => {
	beforeAll(() => initTheme("dark"));

	it("marks the hardware cursor while focused so IME windows open at the draft", () => {
		const dialog = new DialogSelectorComponent(
			"Allow?",
			["Allow", "Deny"],
			() => {},
			() => {},
			{
				onSubmitText: () => {},
			},
		);
		dialog.focused = true;
		dialog.handleInput("n");
		dialog.handleInput("o");
		const focused = dialog.render(80).join("\n");
		expect(focused).toContain(CURSOR_MARKER);
		expect(focused.indexOf("Message: ")).toBeLessThan(focused.indexOf(CURSOR_MARKER));

		dialog.focused = false;
		expect(dialog.render(80).join("\n")).not.toContain(CURSOR_MARKER);
	});
});
