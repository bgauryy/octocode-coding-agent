/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PanelView } from "../src/app/live/PanelView.tsx";
import { parseSgr } from "../src/app/live/sgr.ts";

describe("SGR text", () => {
	it("keeps colour and style and drops every other escape", () => {
		const runs = parseSgr(
			"\x1b[1;31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07\x1b[2J\x1b[10;5Hok\x07\x1b[38;2;1;2;3mz",
		);
		expect(runs.map((run) => run.text).join("")).toBe("red linkokz");
		expect(runs[0]).toEqual({ text: "red", style: { bold: true, color: "#cd3131" } });
		expect(runs[1]?.style).toEqual({});
		expect(runs.at(-1)?.style.color).toBe("rgb(1, 2, 3)");
	});

	it("reads 256-colour and background codes and resets them", () => {
		const runs = parseSgr("\x1b[48;5;196ma\x1b[49mb");
		expect(runs[0]?.style.background).toBe("rgb(255, 0, 0)");
		expect(runs[1]?.style).toEqual({});
	});
});

describe("PanelView", () => {
	it("draws styled rows, forwards keys as terminal sequences and reports its size", async () => {
		const onKey = vi.fn();
		const onSize = vi.fn();
		render(
			<PanelView title="Design" lines={["\x1b[1mhello\x1b[0m", "plain \x1b[2Jtext"]} onKey={onKey} onSize={onSize} />,
		);
		expect(screen.getByText("hello")).toHaveStyle({ fontWeight: "700" });
		expect(screen.getByText("plain text")).toBeTruthy();
		expect(onSize).toHaveBeenCalledWith(expect.any(Number), expect.any(Number));
		const user = userEvent.setup();
		await user.keyboard("a{Enter}{ArrowUp}{Control>}c{/Control}");
		expect(onKey.mock.calls.map(([data]) => data)).toEqual(["a", "\r", "\x1b[A", "\x03"]);
	});
});
