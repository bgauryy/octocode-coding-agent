import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SelectList } from "../src/components/select-list.ts";

const theme = {
	selectedPrefix: (t: string) => t,
	selectedText: (t: string) => t,
	description: (t: string) => t,
	scrollInfo: (t: string) => t,
	noMatch: (t: string) => t,
};
const items = Array.from({ length: 30 }, (_, i) => ({ value: `cmd${i}`, label: `cmd${i}` }));
const make = () => new SelectList(items, 6, theme as never);
const selected = (list: SelectList) => list.getSelectedItem()?.value;

describe("select list keys", () => {
	it("Ctrl+C and Esc cancel once each; Enter confirms", () => {
		const list = make();
		let cancels = 0;
		let picked: string | undefined;
		list.onCancel = () => cancels++;
		list.onSelect = (item) => (picked = item.value);
		list.handleInput("\x03");
		list.handleInput("\x1b");
		assert.equal(cancels, 2);
		list.handleInput("\r");
		assert.equal(picked, "cmd0");
	});

	it("wraps at both ends and Home/End/Page keys keep the selection in the rendered rows", () => {
		const list = make();
		list.handleInput("\x1b[A");
		assert.equal(selected(list), "cmd29");
		assert.ok(list.render(60).some((row) => row.includes("cmd29")));
		list.handleInput("\x1b[B");
		assert.equal(selected(list), "cmd0");
		list.handleInput("\x1b[6~");
		const afterPage = selected(list);
		assert.notEqual(afterPage, "cmd0");
		assert.ok(list.render(60).some((row) => row.includes(afterPage ?? "?")));
		list.handleInput("\x1b[F");
		assert.equal(selected(list), "cmd29");
		list.handleInput("\x1b[5~");
		assert.ok(list.render(60).some((row) => row.includes(selected(list) ?? "?")));
		list.handleInput("\x1b[H");
		assert.equal(selected(list), "cmd0");
	});

	it("an empty filter shows the empty row and Enter selects nothing", () => {
		const list = make();
		let picked = false;
		list.onSelect = () => (picked = true);
		list.setFilter("zzz");
		assert.equal(list.getSelectedItem(), null);
		assert.ok(list.render(60).join("\n").length > 0);
		list.handleInput("\r");
		assert.equal(picked, false);
	});
});
