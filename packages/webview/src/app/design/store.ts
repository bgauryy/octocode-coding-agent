import { create } from "zustand";

export interface GallerySize {
	width: number;
	height: number;
}

interface GalleryState {
	selectedComponent: string;
	selectedVariant: string;
	size: GallerySize;
	setComponent: (name: string) => void;
	setVariant: (variant: string) => void;
	setSize: (size: GallerySize) => void;
}

/** The gallery's selection: which story is shown, its variant and the preview box size. */
export const useGalleryStore = create<GalleryState>()((set) => ({
	selectedComponent: "badges",
	selectedVariant: "default",
	size: { width: 640, height: 360 },
	// A new component starts on its first variant.
	setComponent: (name) => set({ selectedComponent: name, selectedVariant: "default" }),
	setVariant: (variant) => set({ selectedVariant: variant }),
	setSize: (size) => set({ size }),
}));
