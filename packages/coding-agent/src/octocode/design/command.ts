/** `/design`: the in-terminal component gallery. Without a terminal it lists the stories as text. */

import { type Subcommands, say } from "../shared/commands.ts";
import { storyGroups } from "./stories/index.ts";
import type { StoryGroup } from "./story.ts";

/** One line per group followed by its stories. */
export function describeStories(groups: StoryGroup[]): string {
	return groups
		.map((group) =>
			[
				group.name,
				...group.stories.map((story) => `  ${story.name}${story.description ? ` — ${story.description}` : ""}`),
			].join("\n"),
		)
		.join("\n");
}

export function registerDesignCommand(commands: Subcommands, groups: StoryGroup[] = storyGroups): void {
	commands.add("design", {
		description: "Browse terminal components in a gallery",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return say(ctx, describeStories(groups));
			// Loaded on use: the gallery paints with the terminal UI package, which a headless session never loads.
			const { GalleryComponent } = await import("./gallery.ts");
			await ctx.ui.custom<void>(
				(tui, _theme, _keybindings, done) =>
					new GalleryComponent({ groups, onClose: () => done(), requestRender: () => tui.requestRender() }),
			);
		},
	});
}
