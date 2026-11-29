/** @vitest-environment jsdom */
import { act, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { useFollowLatest } from "../src/app/hooks.ts";
import { clock } from "../src/app/model/format.ts";

function Feed({ items }: { items: readonly string[] }) {
	const { unseen, jump } = useFollowLatest(items, items.at(-1), items.length);
	return unseen > 0 ? (
		<button type="button" onClick={jump}>
			{unseen} new
		</button>
	) : null;
}

function page(scrollY: number, height = 2000) {
	Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: height });
	vi.stubGlobal("innerHeight", 800);
	vi.stubGlobal("scrollY", scrollY);
	vi.stubGlobal("scrollTo", vi.fn());
}
afterEach(() => vi.unstubAllGlobals());

it("shows nothing and follows the end while the reader is at the page bottom", () => {
	page(1200);
	const { rerender } = render(<Feed items={["a"]} />);
	rerender(<Feed items={["a", "b"]} />);
	expect(screen.queryByRole("button")).toBeNull();
	expect(window.scrollTo).toHaveBeenCalledWith({ top: 2000, behavior: "auto" });
});

it("counts new entries while scrolled up and jumps to the end on click", async () => {
	page(0);
	const { rerender } = render(<Feed items={["a"]} />);
	act(() => {
		window.dispatchEvent(new Event("scroll"));
	});
	rerender(<Feed items={["a", "b", "c"]} />);
	expect(screen.getByRole("button", { name: "2 new" })).toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "2 new" }));
	expect(window.scrollTo).toHaveBeenCalledWith({ top: 2000, behavior: "smooth" });
	expect(screen.queryByRole("button")).toBeNull();
});

it("clock is the time of day only", () => {
	expect(clock(new Date(2026, 10, 29, 7, 5).getTime())).toBe("07:05");
});
