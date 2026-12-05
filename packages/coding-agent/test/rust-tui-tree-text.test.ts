import { describe, expect, it } from "vitest";
import { flatTree } from "../src/modes/rust-tui/rpc.ts";

const header = "[src terminal:terminal \u2713proven via terminal] t4 ";

describe("the session tree for the Rust client", () => {
	it("shows a typed line without the event loop's header and leaves other entries alone", () => {
		const out = flatTree({
			leafId: "b",
			tree: [
				{
					entry: { type: "message", id: "a", message: { role: "user", content: `${header}fix the footer` } },
					children: [
						{
							entry: {
								type: "message",
								id: "b",
								message: { role: "user", content: [{ type: "text", text: `${header}and more` }] },
							},
							children: [],
						},
						{
							entry: { type: "message", id: "c", message: { role: "assistant", content: `${header}kept` } },
							children: [],
						},
					],
				},
			],
		}) as { nodes: Array<{ entry: { id: string; message: { content: unknown } } }> };
		const content = (id: string) => out.nodes.find((node) => node.entry.id === id)?.entry.message.content;
		expect(content("a")).toBe("fix the footer");
		expect(content("b")).toEqual([{ type: "text", text: "and more" }]);
		expect(content("c")).toBe(`${header}kept`);
	});
});
