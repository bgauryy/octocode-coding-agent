/** @vitest-environment jsdom */
import { render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MermaidBlock } from "../src/app/live/MermaidBlock.tsx";
import { PAGE_CSS } from "../src/styles.ts";

const { mermaid, live } = vi.hoisted(() => ({
	mermaid: { initialize: vi.fn(), render: vi.fn() },
	live: { api: { mermaidScript: vi.fn() } },
}));
vi.mock("../src/app/live/session.tsx", () => ({ useLive: () => live }));
vi.mock("../src/app/live/mermaid-loader.ts", () => ({ loadMermaid: async () => mermaid }));

/** What `classDef cover position:fixed,inset:0` gives a node: the rule in the diagram's style and on its label. */
const COVERING_SVG =
	'<svg id="mmd-cover" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">' +
	"<style>#mmd-cover .cover span { position: fixed; inset: 0; z-index: 2147483647; }</style>" +
	'<g class="node cover" style="position:fixed;inset:0"><foreignObject width="20" height="20">' +
	'<div xmlns="http://www.w3.org/1999/xhtml"><span style="position:fixed;inset:0">cover</span></div>' +
	"</foreignObject></g></svg>";

it("keeps a diagram's own positioning inside the diagram's box", async () => {
	const style = document.createElement("style");
	style.textContent = PAGE_CSS;
	document.head.append(style);
	mermaid.render.mockResolvedValue({ svg: COVERING_SVG });
	render(<MermaidBlock source={"flowchart TD\n  A:::cover\n  classDef cover position:fixed,inset:0"} />);
	const svg = await waitFor(() => {
		const found = document.querySelector(".diagram-canvas svg");
		expect(found).toBeTruthy();
		return found!;
	});
	// Paint containment makes the box the containing block of fixed descendants and clips them to it.
	const box = getComputedStyle(svg.parentElement!);
	const contain = box.getPropertyValue("contain").split(/\s+/);
	expect(contain.some((value) => ["paint", "content", "strict"].includes(value))).toBe(true);
	expect(box.getPropertyValue("overflow")).not.toBe("visible");
});
