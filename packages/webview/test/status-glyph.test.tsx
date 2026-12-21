/** @vitest-environment jsdom */
import { SEMANTIC_UI_STATES, SEMANTIC_STATE_TOKENS } from "@octocodeai/octocode-contracts";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusGlyph, statusBadgeProps } from "../src/app/live/StatusGlyph.tsx";
import { TerminalTranscript } from "../src/app/live/TerminalView.tsx";
import { BASE_CSS } from "../src/styles/base.ts";
import { FEEDBACK_CSS } from "../src/styles/feedback.ts";

describe("StatusGlyph and statusBadgeProps", () => {
	it("produces canonical class slugs, glyphs, and labels for every semantic UI state", () => {
		for (const state of SEMANTIC_UI_STATES) {
			const expected = SEMANTIC_STATE_TOKENS[state];
			const unicode = statusBadgeProps(state);
			expect(unicode.state).toBe(state);
			expect(unicode.glyph).toBe(expected.glyph);
			expect(unicode.label).toBe(expected.label);
			expect(unicode.className).toContain("status-badge");
			expect(unicode.className).toContain(expected.className);
			expect(unicode["data-status"]).toBe(state);

			const ascii = statusBadgeProps(state, { ascii: true });
			expect(ascii.glyph).toBe(expected.asciiGlyph);
		}
		expect(statusBadgeProps("not run").state).toBe("not-run");
		expect(statusBadgeProps("not run").glyph).toBe("◌");
	});

	it("renders decorative glyphs hidden from assistive tech and standalone glyphs with accessible labels", () => {
		const { rerender } = render(<StatusGlyph status="stopped" />);
		const hidden = document.querySelector(".status-glyph.status-stopped");
		expect(hidden).not.toBeNull();
		expect(hidden?.textContent).toBe("■");
		expect(hidden).toHaveAttribute("aria-hidden", "true");
		expect(hidden).toHaveAttribute("data-status", "stopped");

		rerender(<StatusGlyph status="failed" ascii decorative={false} />);
		const standalone = screen.getByRole("img", { name: "Failed" });
		expect(standalone).toHaveTextContent("!");
		expect(standalone).toHaveClass("status-glyph", "status-failed");
	});

	it("renders semantic state glyphs alongside terminal transcript status labels", () => {
		render(
			<TerminalTranscript
				entries={[
					{ id: 1, at: 1_000, command: "bash", output: "ok", status: "done" },
					{ id: 2, at: 2_000, command: "edit", output: "", status: "failed" },
					{ id: 3, at: 3_000, command: "rm", output: "Denied", status: "not run" },
				]}
			/>,
		);
		const log = screen.getByRole("log", { name: "Terminal transcript" });
		const items = within(log).getAllByRole("listitem");

		expect(items[0]).toHaveClass("terminal-entry", "status-done");
		expect(items[0].querySelector(".status-glyph")?.textContent).toBe("✓");
		expect(within(items[0]).getByText("done")).toBeInTheDocument();

		expect(items[1]).toHaveClass("terminal-entry", "status-failed");
		expect(items[1].querySelector(".status-glyph")?.textContent).toBe("✗");
		expect(within(items[1]).getByText("failed")).toBeInTheDocument();

		expect(items[2]).toHaveClass("terminal-entry", "status-not-run");
		expect(items[2].querySelector(".status-glyph")?.textContent).toBe("◌");
		expect(within(items[2]).getByText("not run")).toBeInTheDocument();
	});

	it("defines canonical state tokens and badge rules in BASE_CSS and FEEDBACK_CSS", () => {
		expect(BASE_CSS).toContain("--state-not-run: var(--warning);");
		for (const state of SEMANTIC_UI_STATES) {
			expect(FEEDBACK_CSS).toContain(`.status-${state}`);
		}
		expect(FEEDBACK_CSS).toContain(".status-stopped .terminal-status");
	});
});
