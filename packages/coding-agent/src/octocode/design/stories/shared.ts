/** Stories for patterns every page shares: badge tones, flow notes and narrow wrapping. */

import { ManagePageComponent, type ManagePageOptions, type PageRow } from "../../../theme/manage-page.ts";
import type { SizePreset, Story, StoryGroup } from "../story.ts";

const page = (options: Omit<ManagePageOptions, "onSelect" | "onCancel">, size?: SizePreset) =>
	new ManagePageComponent({
		viewportRows: () => size?.height ?? 24,
		onSelect: () => undefined,
		onCancel: () => undefined,
		...options,
	});

const tones: PageRow[] = [
	{ id: "success", name: "Success", detail: "worked", badge: "ok", tone: "success" },
	{ id: "warning", name: "Warning", detail: "needs a look", badge: "warn", tone: "warning" },
	{ id: "error", name: "Error", detail: "did not work", badge: "failed", tone: "error" },
	{ id: "muted", name: "Muted", detail: "inactive", badge: "off", tone: "muted" },
];

const longDetail =
	"A long description that has to wrap at narrow widths so the continuation lines keep the detail indent and never overflow.";

const stories: Story[] = [
	{
		name: "Badge tones",
		description: "success, warning, error and muted badges.",
		create: (size) => page({ title: "Badge tones", sections: [{ heading: "Tones", rows: tones }] }, size),
	},
	{
		name: "Notes / flow",
		description: "Notes under the list tell where a flow goes next.",
		create: (size) =>
			page(
				{
					title: "Flow notes",
					sections: [{ heading: "Steps", rows: tones.slice(0, 2) }],
					notes: ["Step 1 of 3: pick a row.", "Enter opens it; Escape returns here."],
				},
				size,
			),
	},
	{
		name: "Narrow layout",
		description: "Long detail wraps; pick the 40×30 size to see it.",
		create: (size) =>
			page(
				{
					title: "Narrow layout",
					sections: [
						{
							heading: "Rows",
							rows: [{ id: "long", name: "long-named-row", detail: longDetail, badge: "on", tone: "success" }],
						},
					],
				},
				size,
			),
	},
];

export const sharedGroup: StoryGroup = { name: "Shared patterns", stories };
