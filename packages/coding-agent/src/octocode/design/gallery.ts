/**
 * The gallery screen: story groups on the left, the selected story rendered at the chosen terminal size on the right,
 * key hints below. The preview is a live component; Tab sends keys to it instead of the sidebar.
 */

import { type Component, matchesKey, truncateToWidth, visibleWidth } from "@octocodeai/octocode-tui";
import { theme } from "../../theme/theme.ts";
import { createGalleryStore, type GalleryStore, SIZE_PRESETS, selectedStory, type StoryGroup } from "./story.ts";

const SIDEBAR_WIDTH = 25;
const MIN_PREVIEW = 20;

const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

export interface GalleryOptions {
	groups: StoryGroup[];
	onClose(): void;
	/** Called after a key changed what is shown. */
	requestRender?(): void;
}

export class GalleryComponent implements Component {
	readonly store: GalleryStore;
	private focus: "sidebar" | "preview" = "sidebar";
	private preview: Component | undefined;
	private previewKey = "";

	private readonly options: GalleryOptions;

	constructor(options: GalleryOptions) {
		this.options = options;
		this.store = createGalleryStore(options.groups);
	}

	invalidate(): void {
		this.preview = undefined;
		this.previewKey = "";
	}

	/** The previewed component, created fresh whenever the selected story or size changes. */
	private current(): Component | undefined {
		const { selectedGroupIndex: g, selectedStoryIndex: s, sizeIndex } = this.store.getState();
		const key = `${g}:${s}:${sizeIndex}`;
		if (key !== this.previewKey) {
			this.previewKey = key;
			const size = SIZE_PRESETS[sizeIndex] ?? SIZE_PRESETS[0];
			this.preview = selectedStory(this.store.getState())?.create(size);
		}
		return this.preview;
	}

	handleInput(data: string): void {
		const state = this.store.getState();
		if (this.focus === "preview") {
			// Forward all keys to the preview component, including Escape and Tab.
			// Escape in the preview unfocuses it (back to sidebar) rather than closing the gallery.
			if (matchesKey(data, "escape")) {
				this.current()?.handleInput?.(data);
				this.focus = "sidebar";
			} else if (matchesKey(data, "tab")) {
				this.current()?.handleInput?.(data);
				this.focus = "sidebar";
			} else {
				this.current()?.handleInput?.(data);
			}
		} else {
			// Sidebar focus: navigation keys.
			if (matchesKey(data, "escape")) return this.options.onClose();
			if (matchesKey(data, "tab")) this.focus = "preview";
			else if (data === "j" || matchesKey(data, "down")) state.nextStory();
			else if (data === "k" || matchesKey(data, "up")) state.prevStory();
			else if (data === "s") state.nextSize();
			else if (data === "S") state.prevSize();
		}
		this.options.requestRender?.();
	}

	private sidebar(): string[] {
		const state = this.store.getState();
		const lines: string[] = [];
		state.groups.forEach((group, g) => {
			lines.push(theme.bold(truncateToWidth(group.name, SIDEBAR_WIDTH - 1)));
			group.stories.forEach((story, s) => {
				const on = g === state.selectedGroupIndex && s === state.selectedStoryIndex;
				const text = truncateToWidth(`${on ? "›" : " "} ${story.name}`, SIDEBAR_WIDTH - 1);
				lines.push(
					on ? (this.focus === "sidebar" ? theme.fg("accent", text) : theme.bold(text)) : theme.fg("muted", text),
				);
			});
		});
		return lines;
	}

	private previewPane(room: number): string[] {
		const state = this.store.getState();
		const size = SIZE_PRESETS[state.sizeIndex] ?? SIZE_PRESETS[0];
		const story = selectedStory(state);
		const inner = Math.max(1, Math.min(size.width, room - 2));
		const clipped = inner < size.width ? " (clipped)" : "";
		const label = ` ${story?.name ?? "No stories"} · ${size.label}${clipped} `;
		const border = (text: string) => theme.fg(this.focus === "preview" ? "accent" : "border", text);
		const body = (this.current()?.render(inner) ?? []).slice(0, size.height);
		while (body.length < size.height) body.push("");
		const top = `┌${truncateToWidth(label, inner, "…", false)}${"─".repeat(Math.max(0, inner - visibleWidth(label)))}┐`;
		return [
			border(top),
			...body.map((line) => `${border("│")}${pad(truncateToWidth(line, inner, ""), inner)}${border("│")}`),
			border(`└${"─".repeat(inner)}┘`),
			...(story?.description ? [theme.fg("muted", truncateToWidth(story.description, room))] : []),
		];
	}

	render(width: number): string[] {
		const room = Math.max(MIN_PREVIEW, width - SIDEBAR_WIDTH);
		const left = this.sidebar();
		const right = this.previewPane(room);
		const rows = Math.max(left.length, right.length);
		const lines: string[] = [];
		for (let row = 0; row < rows; row += 1) {
			lines.push(truncateToWidth(`${pad(left[row] ?? "", SIDEBAR_WIDTH)}${right[row] ?? ""}`, width, ""));
		}
		const hints =
			this.focus === "preview"
				? "esc/tab back to sidebar · keys go to component"
				: "j/k ↑/↓ story · s/S size · tab focus · esc close";
		lines.push("", theme.fg("muted", truncateToWidth(`${hints} · focus: ${this.focus}`, width)));
		return lines;
	}
}
