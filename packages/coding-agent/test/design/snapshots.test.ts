import { setKeybindings } from "@octocodeai/octocode-tui";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { storyGroups } from "../../src/octocode/design/stories/index.ts";
import { SIZE_PRESETS } from "../../src/octocode/design/story.ts";
import { initTheme } from "../../src/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
beforeEach(() => setKeybindings(new KeybindingsManager()));

describe.each(storyGroups)("design stories: $name", (group) => {
	describe.each(group.stories)("$name", (story) => {
		it.each(SIZE_PRESETS)("renders at $label", (size) => {
			const lines = story.create(size).render(size.width).map(stripAnsi);
			expect(lines.join("\n")).toMatchSnapshot();
		});
	});
});
