import { toolProgressFraction, toolProgressText, type ApplicationToolProgress } from "@octocodeai/octocode-contracts";
import type { Container, McpToolRenderers } from "../host/types.ts";
import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import { hostRender, hostUi } from "../host.ts";
import type { McpToolDetails } from "../tools.ts";
import { firstQueryPath } from "./call-row.ts";
import { envelopeOf, summarizeEnvelope } from "./envelope.ts";
import { colorJson, isJsonDocument } from "@octocodeai/octocode-common/json-color";

const OUTPUT_PREVIEW_LINES = 5;
/** A collapsed JSON result colours this many characters: more than the preview's wrapped lines can show. */
const JSON_PREVIEW_CHARS = 8192;
const METER_CELLS = 20;

/** `██████░░░░ 3/10 (30%) · message`; without a known total only the text. */
function progressMeter(progress: ApplicationToolProgress): string {
	const fraction = toolProgressFraction(progress);
	const text = visibleControls(toolProgressText(progress)).replace(/\s+/g, " ");
	if (fraction === undefined) return text;
	const filled = Math.round(fraction * METER_CELLS);
	return `${"█".repeat(filled)}${"░".repeat(METER_CELLS - filled)} ${text}`;
}

/** The result row of an MCP tool: a progress meter while it runs, then its output (JSON coloured), previewed until expanded. */
export const renderMcpResult: NonNullable<McpToolRenderers["renderResult"]> = (result, options, theme, context) => {
	const component = (context.lastComponent as Container | undefined) ?? hostUi().container();
	component.clear();
	// A running call that reports progress shows a meter; its text update says the same in words.
	if (context.isPartial && result.progress) {
		component.addChild(hostUi().spacer(1));
		component.addChild(hostUi().text(theme.fg("muted", progressMeter(result.progress)), 0, 0));
		return component;
	}
	const output = hostRender().getTextOutput(result, context.showImages).trim();
	if (!output) return component;
	const outcome = context.isError ? undefined : summarizeEnvelope(envelopeOf(result.structuredContent, output));
	if (outcome) component.addChild(hostUi().text(theme.fg("muted", `⎿ ${outcome}`), 0, 0));
	const styled =
		(!context.isError && isJsonDocument(output)
			? colorJson(output, theme, options.expanded, options.expanded ? Infinity : JSON_PREVIEW_CHARS)
			: context.isError
				? undefined
				: hostRender().colorOutput(theme, output, {
						path: firstQueryPath(context.args),
						expanded: options.expanded,
						previewLines: OUTPUT_PREVIEW_LINES,
					})) ??
		output
			.replace(/\t/g, "   ")
			.split("\n")
			.map((line) => theme.fg(context.isError ? "error" : "toolOutput", line))
			.join("\n");
	component.addChild(hostUi().spacer(1));
	if (options.expanded) {
		component.addChild(hostUi().text(styled, 0, 0));
	} else {
		// Limit wrapped lines, not logical ones: MCP results are often one long JSON line.
		component.addChild(
			hostUi().linePreview({
				text: styled,
				maxVisualLines: OUTPUT_PREVIEW_LINES,
				formatHint: (hidden) =>
					`${theme.fg("muted", `... (${hidden} more lines,`)} ${hostUi().keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
			}),
		);
		const fullOutputPath = (result.details as McpToolDetails | undefined)?.fullOutputPath;
		if (fullOutputPath) component.addChild(hostUi().text(theme.fg("muted", `Full output: ${fullOutputPath}`), 0, 0));
	}
	return component;
};
