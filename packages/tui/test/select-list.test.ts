import assert from "node:assert";
import { describe, it } from "node:test";
import { SelectList } from "../src/components/select-list.ts";
import { visibleWidth } from "@octocodeai/octocode-common/terminal-width";

const testTheme = {
	selectedText: (text: string) => text,
	description: (text: string) => text,
	scrollInfo: (text: string) => text,
	noMatch: (text: string) => text,
};

const visibleIndexOf = (line: string, text: string): number => {
	const index = line.indexOf(text);
	assert.notEqual(index, -1);
	return visibleWidth(line.slice(0, index));
};

describe("SelectList", () => {
	it("marks the selected row with the shared cursor glyph", () => {
		const list = new SelectList(
			[
				{ value: "a", label: "alpha" },
				{ value: "b", label: "beta" },
			],
			5,
			testTheme,
		);
		const rendered = list.render(40);

		assert.ok(rendered[0].startsWith("› alpha"));
		assert.ok(rendered[1].startsWith("  beta"));
	});

	it("jumps to the first and the last item with home and end", () => {
		const items = Array.from({ length: 20 }, (_, i) => ({ value: `v${i}`, label: `item ${i}` }));
		const list = new SelectList(items, 5, testTheme);
		const changes: string[] = [];
		list.onSelectionChange = (item) => changes.push(item.value);
		list.handleInput("\x1b[F");
		assert.strictEqual(list.getSelectedItem()?.value, "v19");
		assert.ok(list.render(40).some((line) => line.startsWith("› item 19")));
		list.handleInput("\x1b[H");
		assert.strictEqual(list.getSelectedItem()?.value, "v0");
		assert.deepStrictEqual(changes, ["v19", "v0"]);
	});

	it("normalizes multiline descriptions to single line", () => {
		const items = [
			{
				value: "test",
				label: "test",
				description: "Line one\nLine two\nLine three",
			},
		];

		const list = new SelectList(items, 5, testTheme);
		const rendered = list.render(100);

		assert.ok(rendered.length > 0);
		assert.ok(!rendered[0].includes("\n"));
		assert.ok(rendered[0].includes("Line one Line two Line three"));
	});

	it("keeps descriptions aligned when the primary text is truncated", () => {
		const items = [
			{ value: "short", label: "short", description: "short description" },
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "long description",
			},
		];

		const list = new SelectList(items, 5, testTheme);
		const rendered = list.render(80);

		assert.equal(visibleIndexOf(rendered[0], "short description"), visibleIndexOf(rendered[1], "long description"));
	});

	it("sizes the primary column from the rows in view, not a long label further down", () => {
		const items = [
			{ value: "a", label: "a", description: "first" },
			{ value: "b", label: "b", description: "second" },
			{ value: "long", label: "a-very-long-skill-name-label", description: "third" },
		];
		const list = new SelectList(items, 2, testTheme, { minPrimaryColumnWidth: 4, maxPrimaryColumnWidth: 32 });

		assert.equal(visibleIndexOf(list.render(80)[0], "first"), 6);
		list.setSelectedIndex(2);
		assert.ok(visibleIndexOf(list.render(80)[1], "third") > 28);
	});

	it("uses the configured minimum primary column width", () => {
		const items = [
			{ value: "a", label: "a", description: "first" },
			{ value: "bb", label: "bb", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		assert.equal(rendered[0].indexOf("first"), 14);
		assert.equal(rendered[1].indexOf("second"), 14);
	});

	it("uses the configured maximum primary column width", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		assert.equal(visibleIndexOf(rendered[0], "first"), 22);
		assert.equal(visibleIndexOf(rendered[1], "second"), 22);
	});

	it("allows overriding primary truncation while preserving description alignment", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 12,
			truncatePrimary: ({ text, maxWidth }) => {
				if (text.length <= maxWidth) {
					return text;
				}

				return `${text.slice(0, Math.max(0, maxWidth - 1))}…`;
			},
		});
		const rendered = list.render(80);

		assert.ok(rendered[0].includes("…"));
		assert.equal(visibleIndexOf(rendered[0], "first"), visibleIndexOf(rendered[1], "second"));
	});
});
