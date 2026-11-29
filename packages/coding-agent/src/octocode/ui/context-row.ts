import { Box, type Component, Text } from "@octocodeai/octocode-tui";
import type { FeatureSetup } from "../../core/features/index.ts";
import type { Theme } from "../../theme/theme.ts";
import { clip } from "../shared/text.ts";

/**
 * Notices the host adds to the model's context on its own (a routing change, the backlog digest, peer updates, the plan
 * reminder). They are shown as one dim row naming what was added, collapsed to its first line; expanding shows the whole
 * text the model got. What the model reads does not change.
 */
export const CONTEXT_ROW_LABELS: Readonly<Record<string, string>> = {
	"octocode-routing": "routing",
	"octocode-weak-tier": "routing",
	"backlog-digest": "backlog",
	"backlog-events": "backlog",
	"octocode-plan-reminder": "plan",
};

const PREVIEW = 100;
const SOURCE_HEADER = /^\[src /;

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("\n")
			: "";

/** The dim row for one injected message. */
function contextRow(
	label: string,
	message: { content?: unknown },
	options: { expanded?: boolean; outputPad?: number },
	theme: Theme,
): Component {
	const text = textOf(message.content).trim();
	const box = new Box(options.outputPad ?? 1, 0);
	// The source header line says who sent it, not what; the preview starts at the first line after it.
	const preview = text.split("\n").find((line) => line.trim() !== "" && !SOURCE_HEADER.test(line)) ?? "";
	const body = options.expanded ? text : clip(preview, PREVIEW);
	box.addChild(new Text(theme.fg("dim", `· ${label}: ${body}`), 0, 0));
	return box;
}

/** Registers the dim row for every injected-context message type. */
export function registerContextRows(api: FeatureSetup): void {
	for (const [type, label] of Object.entries(CONTEXT_ROW_LABELS))
		api.renderers.message(type, (message, options, theme) => contextRow(label, message, options, theme));
}
