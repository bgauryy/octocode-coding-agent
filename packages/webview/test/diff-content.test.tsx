/** @vitest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { DIFF_MAX_ROWS, DiffView } from "../src/app/live/DiffView.tsx";

it("counts lines beginning with double signs as changes inside unified diff hunks", () => {
	render(
		<DiffView
			diffs={[
				{
					path: "counter.ts",
					type: "edit",
					diff: "--- a/counter.ts\n+++ b/counter.ts\n@@ -1,2 +1,2 @@\n---counter;\n+++counter;\n context",
				},
			]}
		/>,
	);
	const file = screen.getByRole("figure", { name: "counter.ts: 1 added, 1 removed" });
	expect(within(file).getByText("--- a/counter.ts")).toHaveClass("diff-meta");
	expect(within(file).getByText("+++ b/counter.ts")).toHaveClass("diff-meta");
	expect(within(file).getByText("---counter;")).toHaveClass("diff-del");
	expect(within(file).getByText("+++counter;")).toHaveClass("diff-add");
});

it("keeps multiple sequential edits to the same file visible", () => {
	render(
		<DiffView
			diffs={[
				{ path: "a.ts", type: "edit", diff: "@@ -1 +1 @@\n-first\n+second" },
				{ path: "a.ts", type: "edit", diff: "@@ -1 +1 @@\n-second\n+third" },
			]}
		/>,
	);
	expect(screen.getAllByRole("figure")).toHaveLength(2);
	expect(screen.getByText("+second")).toBeInTheDocument();
	expect(screen.getByText("+third")).toBeInTheDocument();
});

it("caps rendered diff rows at 2,000 until expanded while preserving full line stats", () => {
	const bodyLines = Array.from({ length: DIFF_MAX_ROWS + 250 }, (_, index) => `+line-${index + 1}`);
	const diff = `@@ -0,0 +1,${bodyLines.length} @@\n${bodyLines.join("\n")}`;
	const totalRows = bodyLines.length + 1;
	const { container } = render(<DiffView diffs={[{ path: "large.ts", type: "edit", diff }]} />);

	expect(screen.getByRole("figure", { name: `large.ts: ${bodyLines.length} added, 0 removed` })).toBeInTheDocument();
	expect(container.querySelectorAll("pre.diff-body > span")).toHaveLength(DIFF_MAX_ROWS);
	expect(screen.queryByText(`+line-${bodyLines.length}`)).toBeNull();

	const toggle = screen.getByRole("button", { name: `Show all ${totalRows} lines` });
	fireEvent.click(toggle);
	expect(container.querySelectorAll("pre.diff-body > span")).toHaveLength(totalRows);
	expect(screen.getByText(`+line-${bodyLines.length}`)).toBeInTheDocument();
});
