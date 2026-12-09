/** Injected context shows as one dim row, collapsed to its first line after the source header. */
import { describe, expect, it } from "vitest";
import { harnessSource, sourcedText } from "../../src/octocode/events/source.ts";
import { CONTEXT_ROW_LABELS, registerContextRows } from "../../src/octocode/ui/context-row.ts";
import { rendered, theme } from "./fake-host.ts";

type Any = any;

function renderers() {
	const map = new Map<string, Any>();
	registerContextRows({ renderers: { message: (type: string, render: Any) => map.set(type, render) } } as Any);
	return map;
}

describe("context rows", () => {
	const content = sourcedText("Routing changed: small now runs p/flash.\nSecond line.", harnessSource("routing"));

	it("covers routing, backlog and plan notices", () => {
		expect([...renderers().keys()].sort()).toEqual(Object.keys(CONTEXT_ROW_LABELS).sort());
	});

	it("collapses to one line that skips the source header", () => {
		const row = renderers().get("octocode-routing")({ content }, { expanded: false }, theme);
		expect(rendered(row).trim()).toBe("· routing: Routing changed: small now runs p/flash.");
	});

	it("expands to the whole text the model received", () => {
		const row = renderers().get("backlog-digest")({ content }, { expanded: true }, theme);
		const out = rendered(row);
		// The source header says who sent it, so the row leaves it out (ui/context-row.ts).
		expect(out).toContain("· backlog: Routing changed: small now runs p/flash.");
		expect(out).not.toContain("[src ");
		expect(out).toContain("Second line.");
	});
});
