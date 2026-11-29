/** Stories for the list → detail → action page (`ManagePageComponent`). */

import { ManagePageComponent, type ManagePageOptions } from "../../../theme/manage-page.ts";
import type { SizePreset, Story, StoryGroup } from "../story.ts";

/** A page over `options` whose callbacks do nothing: stories only look at the page. */
const page = (options: Omit<ManagePageOptions, "onSelect" | "onCancel">, size?: SizePreset) =>
	new ManagePageComponent({
		viewportRows: () => size?.height ?? 24,
		onSelect: () => undefined,
		onCancel: () => undefined,
		...options,
	});

const stories: Story[] = [
	{
		name: "List page",
		description: "Sections of rows with badges and tones, like /security.",
		create: (size) =>
			page(
				{
					title: "Security — 4 rules",
					sections: [
						{
							heading: "Permissions",
							rows: [
								{ id: "bash", name: "bash", detail: "ask before running", badge: "ask", tone: "warning" },
								{ id: "edit", name: "edit", detail: "inside the workspace", badge: "on", tone: "success" },
							],
						},
						{
							heading: "Network",
							rows: [
								{ id: "web", name: "web", detail: "public pages only", badge: "off", tone: "muted" },
								{ id: "mcp", name: "mcp", detail: "server unreachable", badge: "failed", tone: "error" },
							],
						},
					],
				},
				size,
			),
	},
	{
		name: "Detail page",
		description: "Facts and a single Actions section.",
		create: (size) =>
			page(
				{
					title: "Rule — bash",
					facts: [
						{ label: "Scope", value: "this workspace" },
						{ label: "State", value: "ask before running" },
						{ label: "Changed", value: "2 days ago" },
					],
					sections: [
						{
							heading: "Actions",
							rows: [
								{ id: "allow", name: "Allow always" },
								{ id: "deny", name: "Deny" },
								{ id: "reset", name: "Reset to default" },
							],
						},
					],
				},
				size,
			),
	},
	{
		name: "Empty state",
		description: "A section without rows shows its empty message.",
		create: (size) =>
			page({ title: "Memories", sections: [{ heading: "Saved", rows: [], empty: "Nothing saved yet." }] }, size),
	},
	{
		name: "Loading state",
		description: "A note while data loads.",
		create: (size) =>
			page({ title: "Models", sections: [{ heading: "Available", rows: [] }], notes: ["Loading..."] }, size),
	},
	{
		name: "Error state",
		description: "Alerts in the error colour above the notes.",
		create: (size) =>
			page(
				{
					title: "Servers",
					alerts: ["Could not read servers.json: unexpected token at line 3.", "Server `docs` exited with code 1."],
					sections: [{ heading: "Servers", rows: [], empty: "No servers loaded." }],
					notes: ["Fix the file, then reopen this page."],
				},
				size,
			),
	},
];

export const managePageGroup: StoryGroup = { name: "Manage page", stories };
