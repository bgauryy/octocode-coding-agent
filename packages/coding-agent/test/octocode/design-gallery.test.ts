import { setKeybindings } from "@octocodeai/octocode-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import type { CommandContext } from "../../src/core/features/index.ts";
import { describeStories, registerDesignCommand } from "../../src/octocode/design/command.ts";
import { GalleryComponent } from "../../src/octocode/design/gallery.ts";
import { storyGroups } from "../../src/octocode/design/stories/index.ts";
import { createGalleryStore, SIZE_PRESETS, selectedStory } from "../../src/octocode/design/story.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { initTheme } from "../../src/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
beforeEach(() => setKeybindings(new KeybindingsManager()));

const total = storyGroups.reduce((sum, group) => sum + group.stories.length, 0);

describe("story store", () => {
	it("starts on the first story and first size", () => {
		const state = createGalleryStore(storyGroups).getState();
		expect(state.groups).toBe(storyGroups);
		expect([state.selectedGroupIndex, state.selectedStoryIndex, state.sizeIndex]).toEqual([0, 0, 0]);
		expect(selectedStory(state)?.name).toBe("List page");
		expect(SIZE_PRESETS.length).toBeGreaterThanOrEqual(5);
	});

	it("walks every story across groups and stops at both ends", () => {
		const store = createGalleryStore(storyGroups);
		store.getState().prevStory();
		expect(store.getState().selectedStoryIndex).toBe(0);
		const seen = [selectedStory(store.getState())?.name];
		for (let i = 0; i < total + 2; i += 1) {
			store.getState().nextStory();
			seen.push(selectedStory(store.getState())?.name);
		}
		expect(new Set(seen).size).toBe(total);
		expect(store.getState().selectedGroupIndex).toBe(storyGroups.length - 1);
		store.getState().prevStory();
		expect(selectedStory(store.getState())?.name).toBe(seen[total - 2]);
	});

	it("cycles sizes both ways", () => {
		const store = createGalleryStore(storyGroups);
		store.getState().prevSize();
		expect(store.getState().sizeIndex).toBe(SIZE_PRESETS.length - 1);
		store.getState().nextSize();
		expect(store.getState().sizeIndex).toBe(0);
	});
});

describe("stories", () => {
	it("has the required stories", () => {
		const names = storyGroups.flatMap((group) => group.stories.map((story) => story.name));
		expect(names).toEqual(
			expect.arrayContaining([
				"List page",
				"Detail page",
				"Empty state",
				"Loading state",
				"Error state",
				"Badge tones",
				"Narrow layout",
			]),
		);
	});

	it.each(storyGroups.flatMap((group) => group.stories.map((story) => [story.name, story] as const)))(
		"%s renders at 80 columns",
		(_name, story) => {
			const lines = story.create().render(80);
			expect(lines.length).toBeGreaterThan(0);
		},
	);
});

describe("gallery component", () => {
	it.each(SIZE_PRESETS.map((size) => [size.label] as const))("renders at the %s preset", (label) => {
		const onClose = vi.fn();
		const gallery = new GalleryComponent({ groups: storyGroups, onClose });
		while (SIZE_PRESETS[gallery.store.getState().sizeIndex]?.label !== label) gallery.handleInput("s");
		for (const width of [80, 120]) {
			const text = stripAnsi(gallery.render(width).join("\n"));
			expect(text).toContain(label);
			expect(text).toContain("List page");
		}
	});

	it("navigates, cycles size, toggles focus and closes", () => {
		const onClose = vi.fn();
		const gallery = new GalleryComponent({ groups: storyGroups, onClose });
		gallery.handleInput("j");
		expect(gallery.store.getState().selectedStoryIndex).toBe(1);
		gallery.handleInput("\x1b[A");
		expect(gallery.store.getState().selectedStoryIndex).toBe(0);
		gallery.handleInput("s");
		expect(gallery.store.getState().sizeIndex).toBe(1);
		gallery.handleInput("S");
		expect(gallery.store.getState().sizeIndex).toBe(0);
		gallery.handleInput("\t");
		gallery.handleInput("j");
		expect(gallery.store.getState().selectedStoryIndex).toBe(0);
		expect(stripAnsi(gallery.render(100).join("\n"))).toContain("focus: preview");
		// First Escape: preview → sidebar (does not close)
		gallery.handleInput("\x1b");
		expect(onClose).not.toHaveBeenCalled();
		// Second Escape: sidebar → close
		gallery.handleInput("\x1b");
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("forwards keys to the preview component when preview is focused", () => {
		const onClose = vi.fn();
		const gallery = new GalleryComponent({ groups: storyGroups, onClose });
		gallery.render(80);
		gallery.handleInput("\t");
		const preview = (gallery as any).current() as { handleInput?: (data: string) => void };
		expect(preview).toBeDefined();
		const received: string[] = [];
		const original = preview.handleInput?.bind(preview);
		preview.handleInput = (data: string) => {
			received.push(data);
			original?.(data);
		};
		gallery.handleInput("j");
		expect(gallery.store.getState().selectedStoryIndex).toBe(0);
		expect(received).toContain("j");
		// Escape reaches the preview AND unfocuses back to sidebar
		gallery.handleInput("\x1b");
		expect(received).toContain("\x1b");
		expect(onClose).not.toHaveBeenCalled();
		// Now sidebar is focused — Escape closes the gallery
		gallery.handleInput("\x1b");
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("passes the active size preset to story.create()", () => {
		const onClose = vi.fn();
		const gallery = new GalleryComponent({ groups: storyGroups, onClose });
		while (SIZE_PRESETS[gallery.store.getState().sizeIndex]?.label !== "60×20") gallery.handleInput("s");
		gallery.render(80);
		const preview = (gallery as any).current();
		expect(preview).toBeDefined();
		const lines = preview.render(60);
		expect(lines.length).toBeGreaterThan(0);
	});

	it("narrow layout story wraps detail at 40 columns", () => {
		const narrowStory = storyGroups.flatMap((g) => g.stories).find((s) => s.name === "Narrow layout");
		expect(narrowStory).toBeDefined();
		const size = SIZE_PRESETS.find((s) => s.width === 40);
		const component = narrowStory!.create(size);
		const lines = component.render(40);
		// At 40 columns, the long detail should wrap to multiple lines
		expect(lines.length).toBeGreaterThan(3);
		// Every line should fit within 40 columns
		for (const line of lines) {
			expect(stripAnsi(line).length).toBeLessThanOrEqual(40);
		}
	});
});

describe("/design command", () => {
	it("lists stories without a terminal", async () => {
		const notify = vi.fn();
		const commands = new Subcommands();
		registerDesignCommand(commands);
		const ctx = { hasUI: false, ui: { notify } } as unknown as CommandContext;
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		let written = "";
		try {
			await commands.get("design")!.handler("", ctx);
			written = write.mock.calls.map(([chunk]) => String(chunk)).join("");
		} finally {
			write.mockRestore();
		}
		expect(written).toContain("Badge tones");
		const text = describeStories(storyGroups);
		expect(text).toContain("Manage page");
		expect(text).toContain("Error state");
	});

	it("opens the gallery through ui.custom with a terminal", async () => {
		const commands = new Subcommands();
		registerDesignCommand(commands);
		let component: GalleryComponent | undefined;
		const ui = {
			custom: (factory: (...args: unknown[]) => GalleryComponent) =>
				new Promise<void>((resolve) => {
					component = factory({ requestRender: () => undefined }, undefined, undefined, resolve);
					component.handleInput("\x1b");
				}),
		};
		await commands.get("design")!.handler("", { hasUI: true, ui } as unknown as CommandContext);
		expect(component?.render(80).length).toBeGreaterThan(0);
	});
});
