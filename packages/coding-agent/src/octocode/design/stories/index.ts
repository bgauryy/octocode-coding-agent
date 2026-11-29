import type { StoryGroup } from "../story.ts";
import { managePageGroup } from "./manage-page.ts";
import { sharedGroup } from "./shared.ts";

/** Every story group the gallery shows, in sidebar order. */
export const storyGroups: StoryGroup[] = [managePageGroup, sharedGroup];
