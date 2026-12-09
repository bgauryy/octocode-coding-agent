import { describe, expect, it } from "vitest";
import { createWidgetHost } from "../src/modes/rust-tui/widgets.ts";

describe("createWidgetHost width accounting for Rust TUI widget padding", () => {
	it("renders component widgets at columns - 2 so 1-col horizontal padding on each side never wraps right-aligned stats", () => {
		const sent: Array<{ key: string; lines: string[] | undefined }> = [];
		const host = createWidgetHost((key, lines) => sent.push({ key, lines }));
		const seenWidths: number[] = [];

		host.resize(120, 40);
		host.mount("octocode-agents", (tui) => ({
			invalidate() {},
			render(width) {
				seenWidths.push(width);
				const termCols = (tui as unknown as { terminal: { columns: number } }).terminal.columns;
				expect(termCols).toBe(118);
				return ["x".repeat(width)];
			},
		}));

		expect(seenWidths).toEqual([118]);
		expect(sent.at(-1)?.lines?.[0]).toHaveLength(118);
	});
});
