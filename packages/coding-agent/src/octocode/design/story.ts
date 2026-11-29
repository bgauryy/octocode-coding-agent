/**
 * The component gallery's model: a story is a named component factory, stories are grouped, and one store tracks
 * which story is previewed at which terminal size.
 */

import type { Component } from "@octocodeai/octocode-tui";
import { createStore, type StoreApi } from "zustand/vanilla";

/** A named story: a component factory plus an optional description. */
export interface Story {
	name: string;
	description?: string;
	/** Create the component to preview. Called fresh each time the story or size changes. */
	create(size?: SizePreset): Component;
}

/** A group of related stories. */
export interface StoryGroup {
	name: string;
	stories: Story[];
}

/** Terminal size preset. */
export interface SizePreset {
	label: string;
	width: number;
	height: number;
}

export const SIZE_PRESETS: SizePreset[] = [
	{ label: "80×24", width: 80, height: 24 },
	{ label: "120×40", width: 120, height: 40 },
	{ label: "60×20", width: 60, height: 20 },
	{ label: "40×30", width: 40, height: 30 },
	{ label: "160×24", width: 160, height: 24 },
];

export interface GalleryState {
	groups: StoryGroup[];
	selectedGroupIndex: number;
	selectedStoryIndex: number;
	sizeIndex: number;
	/** Move to the next story, continuing into the next group; stops at the last story. */
	nextStory(): void;
	/** Move to the previous story, continuing into the previous group; stops at the first story. */
	prevStory(): void;
	/** Cycle to the next size preset, wrapping to the first. */
	nextSize(): void;
	/** Cycle to the previous size preset, wrapping to the last. */
	prevSize(): void;
}

export type GalleryStore = StoreApi<GalleryState>;

/** The story under the cursor, or undefined when the gallery has no stories. */
export function selectedStory(state: Pick<GalleryState, "groups" | "selectedGroupIndex" | "selectedStoryIndex">) {
	return state.groups[state.selectedGroupIndex]?.stories[state.selectedStoryIndex];
}

/** Create the gallery state over `groups` (groups without stories are skipped by navigation). */
export function createGalleryStore(groups: StoryGroup[]): GalleryStore {
	const first = groups.findIndex((group) => group.stories.length > 0);
	return createStore<GalleryState>()((set, get) => ({
		groups,
		selectedGroupIndex: Math.max(0, first),
		selectedStoryIndex: 0,
		sizeIndex: 0,
		nextStory() {
			const { selectedGroupIndex: g, selectedStoryIndex: s } = get();
			if (s + 1 < (groups[g]?.stories.length ?? 0)) return set({ selectedStoryIndex: s + 1 });
			const next = groups.findIndex((group, index) => index > g && group.stories.length > 0);
			if (next >= 0) set({ selectedGroupIndex: next, selectedStoryIndex: 0 });
		},
		prevStory() {
			const { selectedGroupIndex: g, selectedStoryIndex: s } = get();
			if (s > 0) return set({ selectedStoryIndex: s - 1 });
			for (let index = g - 1; index >= 0; index -= 1) {
				const count = groups[index]?.stories.length ?? 0;
				if (count > 0) return set({ selectedGroupIndex: index, selectedStoryIndex: count - 1 });
			}
		},
		nextSize: () => set({ sizeIndex: (get().sizeIndex + 1) % SIZE_PRESETS.length }),
		prevSize: () => set({ sizeIndex: (get().sizeIndex + SIZE_PRESETS.length - 1) % SIZE_PRESETS.length }),
	}));
}
