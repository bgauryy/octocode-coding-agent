import { setKeybindings, type TuiMouseEvent } from "@octocodeai/octocode-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { ManagePageComponent } from "../../src/theme/manage-page.ts";
import { initTheme } from "../../src/theme/theme.ts";

beforeAll(() => initTheme("dark"));
beforeEach(() => setKeybindings(new KeybindingsManager()));

const mouse = (type: TuiMouseEvent["type"], y: number, clickCount?: number): TuiMouseEvent => ({
	type,
	button: "left",
	x: 2,
	y,
	screenX: 2,
	screenY: y,
	width: 80,
	height: 24,
	shift: false,
	alt: false,
	ctrl: false,
	clickCount,
});

function setup() {
	const onSelect = vi.fn();
	const page = new ManagePageComponent({
		viewportRows: () => 24,
		onSelect,
		onCancel: () => undefined,
		title: "Pick",
		sections: [
			{
				heading: "Items",
				rows: [
					{ id: "a", name: "a" },
					{ id: "b", name: "b" },
				],
			},
		],
	});
	const lines = page.render(80).map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
	const row = lines.findIndex((line) => line.includes("b") && !line.includes("›") && /\bb\b/.test(line));
	return { page, onSelect, row };
}

describe("manage page double-click", () => {
	it("a single click selects without opening", () => {
		const { page, onSelect, row } = setup();
		page.handleMouse(mouse("press", row, 1));
		page.handleMouse(mouse("click", row, 1));
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("a double-click opens the clicked row", () => {
		const { page, onSelect, row } = setup();
		page.handleMouse(mouse("press", row, 2));
		page.handleMouse(mouse("click", row, 2));
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("b");
	});
});
