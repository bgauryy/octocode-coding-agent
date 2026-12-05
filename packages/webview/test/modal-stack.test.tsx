/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { CommandPalette } from "../src/app/features/CommandPalette.tsx";
import { Popover } from "../src/app/features/Popover.tsx";
import { Sheet } from "../src/app/ui/Sheet.tsx";

function Layers({ a = false, b = false, c = false }: { a?: boolean; b?: boolean; c?: boolean }) {
	return (
		<>
			<button type="button">Page opener</button>
			{a && (
				<Sheet label="A" onClose={() => {}} initialFocus={() => document.getElementById("a-focus")}>
					<button id="a-focus" type="button">
						Open B
					</button>
				</Sheet>
			)}
			{b && (
				<Sheet label="B" onClose={() => {}} initialFocus={() => document.getElementById("b-focus")}>
					<button id="b-focus" type="button">
						Open C
					</button>
				</Sheet>
			)}
			{c && (
				<Sheet label="C" onClose={() => {}} initialFocus={() => document.getElementById("c-focus")}>
					<button id="c-focus" type="button">
						Close C
					</button>
				</Sheet>
			)}
		</>
	);
}

it("restores the connected page opener after lower dialogs close under a third dialog", async () => {
	const view = render(<Layers />);
	const page = screen.getByRole("button", { name: "Page opener" });
	page.focus();
	view.rerender(<Layers a />);
	expect(screen.getByRole("button", { name: "Open B" })).toHaveFocus();
	view.rerender(<Layers a b />);
	expect(screen.getByRole("button", { name: "Open C" })).toHaveFocus();
	view.rerender(<Layers a b c />);
	const top = screen.getByRole("button", { name: "Close C" });
	expect(top).toHaveFocus();
	view.rerender(<Layers b c />);
	view.rerender(<Layers c />);
	expect(top).toHaveFocus();
	expect(document.body.style.overflow).toBe("hidden");
	view.rerender(<Layers />);
	await waitFor(() => expect(page).toHaveFocus());
	expect(document.body.style.overflow).toBe("");
});

it("returns to the original opener after replacing a detail sheet with an editor", async () => {
	const view = render(<Layers />);
	const page = screen.getByRole("button", { name: "Page opener" });
	page.focus();
	view.rerender(<Layers a />);
	await act(async () => view.rerender(<Layers b />));
	expect(screen.getByRole("button", { name: "Open C" })).toHaveFocus();
	view.rerender(<Layers />);
	await waitFor(() => expect(page).toHaveFocus());
});

it("dismisses an item's Actions menu before its sheet and when focus leaves", async () => {
	const user = userEvent.setup();
	const close = vi.fn();
	render(
		<Sheet label="Item" onClose={close}>
			<Popover summary="Actions">
				<button type="button">Edit item</button>
			</Popover>
			<button type="button">Add a comment</button>
		</Sheet>,
	);
	const trigger = screen.getByText("Actions");
	const menu = trigger.closest("details")!;
	await user.click(trigger);
	const edit = screen.getByRole("button", { name: "Edit item" });
	edit.focus();
	await user.keyboard("{Escape}");
	expect(menu.open).toBe(false);
	expect(close).not.toHaveBeenCalled();
	expect(trigger).toHaveFocus();
	await user.click(trigger);
	edit.focus();
	fireEvent.keyDown(edit, { key: "Escape", isComposing: true });
	expect(menu.open).toBe(true);
	screen.getByRole("button", { name: "Add a comment" }).focus();
	expect(menu.open).toBe(false);
	await user.keyboard("{Escape}");
	expect(close).toHaveBeenCalledOnce();
});

it("offers a close button and announces an empty command search", async () => {
	const user = userEvent.setup();
	const close = vi.fn();
	render(<CommandPalette commands={[]} onClose={close} />);
	await user.type(screen.getByRole("combobox"), "missing");
	expect(screen.getByRole("status")).toHaveTextContent("No results for “missing”");
	await user.click(screen.getByRole("button", { name: "Close command palette" }));
	expect(close).toHaveBeenCalledOnce();
});

it("makes the workspace interactive before a palette command moves focus to its target", async () => {
	const user = userEvent.setup();
	const run = vi.fn(() => {
		const answer = screen.getByText("Answer here");
		const inert = answer.closest("[inert]");
		answer.focus();
		return inert;
	});
	function Workspace() {
		const [open, setOpen] = useState(false);
		return (
			<>
				<div inert={open}>
					<button type="button" onClick={() => setOpen(true)}>
						Search commands
					</button>
					<button type="button">Answer here</button>
				</div>
				{open && (
					<CommandPalette
						commands={[{ id: "answer", label: "Answer", group: "Actions", run }]}
						onClose={() => setOpen(false)}
					/>
				)}
			</>
		);
	}
	render(<Workspace />);
	await user.click(screen.getByRole("button", { name: "Search commands" }));
	await user.keyboard("{Enter}");
	expect(run).toHaveReturnedWith(null);
	expect(screen.getByRole("button", { name: "Answer here" })).toHaveFocus();
});
