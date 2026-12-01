/**
 * Tool HTML renderer for custom tools in HTML export.
 *
 * Renders tool calls and results to HTML from their display (the data every surface draws); a tool without one is
 * drawn by its TUI renderers with the ANSI output converted to HTML.
 */

import type { ImageContent, TextContent } from "@octocodeai/octocode-ai";
import { resultPurposeData } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { Component } from "@octocodeai/octocode-common/terminal-types";
import type { Theme } from "../../theme/theme.ts";
import type { ToolRenderContext, ToolRenderers } from "../features/types.ts";
import { buildToolDisplay } from "../application/transcript-display.ts";
import { recordProblem } from "../diagnostics-log.ts";
import { ansiLinesToHtml } from "@octocodeai/octocode-common/ansi-to-html";
import { displayCallHtml, displayResultHtml } from "./display-html.ts";
import type { ToolHtmlRenderer } from "./index.ts";

interface ToolHtmlRendererDeps {
	/** Renderers of calls to a tool, as resolved by features and the registered tool */
	getToolRenderers: (name: string) => ToolRenderers | undefined;
	/** Theme for styling */
	theme: Theme;
	/** Working directory for render context */
	cwd: string;
	/** Terminal width for rendering (default: 100) */
	width?: number;
	/** The reason row of a tool call, as the terminal draws it; supplied by the host because `core/` cannot import the tool views. */
	reasonRow: ToolRowView;
	/** The purpose block below a tool result (what its own data states per query row), likewise supplied by the host. */
	purposeRows: ToolRowView;
	/**
	 * The row the terminal draws when a tool's call renderer throws, likewise supplied by the host. Without it such an
	 * error propagates and the export fails naming it.
	 */
	callFailure?: CallFailureView;
	/** The outcome the terminal draws when a tool's result renderer throws (`label` is `Result`); as `callFailure`. */
	resultFailure?: ResultFailureView;
}

export type CallFailureView = (
	toolName: string,
	args: unknown,
	context: ToolRenderContext,
	error: unknown,
) => Component;

export type ResultFailureView = (
	label: string,
	error: unknown,
	output: string,
	context: ToolRenderContext,
) => Component;

export type ToolRowView = (
	toolName: string,
	args: unknown,
	structuredContent?: unknown,
	expanded?: boolean,
	shownReason?: string,
) => Component | undefined;

/**
 * Create a tool HTML renderer.
 *
 * The renderer looks up tool definitions and invokes their renderCall/renderResult
 * methods, converting the resulting TUI Component output (ANSI) to HTML.
 */
const ANSI_ESCAPE_REGEX = /\x1b\[[\d;]*m/g;

function isBlankRenderedLine(line: string): boolean {
	return line.replace(ANSI_ESCAPE_REGEX, "").trim().length === 0;
}

function trimRenderedResultLines(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && isBlankRenderedLine(lines[start])) start++;
	while (end > start && isBlankRenderedLine(lines[end - 1])) end--;
	return lines.slice(start, end);
}

export function createToolHtmlRenderer(deps: ToolHtmlRendererDeps): ToolHtmlRenderer {
	const { getToolRenderers, theme, cwd, width = 100, reasonRow, purposeRows, callFailure, resultFailure } = deps;

	/**
	 * A tool's own renderer is feature code: a throw is logged, then drawn as the terminal's failure row, never dropped.
	 * Without that row the error propagates.
	 */
	const logFailure = (toolName: string, part: "call" | "result", error: unknown, drawn: boolean): void => {
		recordProblem("export", `${toolName} ${part} renderer failed: ${errorMessage(error)}`);
		if (!drawn) throw error;
	};

	const renderedCallComponents = new Map<string, Component>();
	const renderedResultComponents = new Map<string, Component>();
	const renderedStates = new Map<string, any>();
	const renderedArgs = new Map<string, unknown>();

	const getState = (toolCallId: string): any => {
		let state = renderedStates.get(toolCallId);
		if (!state) {
			state = {};
			renderedStates.set(toolCallId, state);
		}
		return state;
	};

	const createRenderContext = (
		toolCallId: string,
		lastComponent: Component | undefined,
		expanded: boolean,
		isPartial: boolean,
		isError: boolean,
	): ToolRenderContext => {
		return {
			args: renderedArgs.get(toolCallId),
			toolCallId,
			invalidate: () => {},
			lastComponent,
			state: getState(toolCallId),
			cwd,
			executionStarted: true,
			argsComplete: true,
			isPartial,
			expanded,
			showImages: false,
			isError,
			durationMs: undefined,
			outputPad: 1,
		};
	};

	return {
		renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined {
			renderedArgs.set(toolCallId, args);
			const toolDef = getToolRenderers(toolName);
			// A tool with a display is drawn from it, like every other surface; terminal output is the fallback.
			if (toolDef?.display) {
				const display = buildToolDisplay(toolDef.display, { toolName, args, text: "", status: "running" });
				const metadata = reasonRow(toolName, args, undefined, true, display.reason)?.render(width) ?? [];
				return displayCallHtml(display) + ansiLinesToHtml(metadata);
			}
			if (!toolDef?.renderCall) {
				return undefined;
			}

			const context = createRenderContext(toolCallId, renderedCallComponents.get(toolCallId), false, true, false);
			let lines: string[];
			try {
				const component = toolDef.renderCall(args, theme, context);
				lines = [...component.render(width)];
				renderedCallComponents.set(toolCallId, component);
			} catch (error) {
				renderedCallComponents.delete(toolCallId);
				logFailure(toolName, "call", error, callFailure !== undefined);
				lines = callFailure!(toolName, args, { ...context, lastComponent: undefined }, error).render(width);
			}
			// The shared reason row of the TUI, so an exported native call states its goal under its header.
			lines.push(...(reasonRow(toolName, args, undefined, true)?.render(width) ?? []));
			return ansiLinesToHtml(lines);
		},

		renderResult(
			toolCallId: string,
			toolName: string,
			result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
			details: unknown,
			isError: boolean,
			structuredContent?: unknown,
		): { collapsed?: string; expanded?: string } | undefined {
			const toolDef = getToolRenderers(toolName);
			if (toolDef?.display) {
				const content = result as (TextContent | ImageContent)[];
				const display = buildToolDisplay(toolDef.display, {
					toolName,
					args: renderedArgs.get(toolCallId),
					result: { content, details, isError, structuredContent },
					text: content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
					status: isError ? "failed" : "completed",
				});
				// The call header already states a native call's reason; an MCP call's comes from its result.
				const reason = display.reason && renderedArgs.has(toolCallId) ? "" : (display.reason ?? "");
				const lead = reason
					? `<div class="tool-reason">↳ ${reason.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</div>`
					: "";
				const html = displayResultHtml(display);
				const stated = resultPurposeData({ structuredContent, content: result });
				const metadata = (expanded: boolean) =>
					ansiLinesToHtml(purposeRows(toolName, renderedArgs.get(toolCallId), stated, expanded)?.render(width) ?? []);
				const collapsed = lead + html.collapsed + metadata(false);
				const expanded = lead + html.expanded + metadata(true);
				return { ...(collapsed !== expanded ? { collapsed } : {}), expanded };
			}
			const renderResult = toolDef?.renderResult;
			if (!renderResult) {
				return undefined;
			}
			// An MCP call's purpose comes from its result, so it opens the result, right under the call. Without the
			// arguments a native tool's reason row (drawn with its call) is not repeated here.
			const stated = resultPurposeData({ structuredContent, content: result });
			const purpose = (expanded: boolean) => reasonRow(toolName, undefined, stated, expanded)?.render(width) ?? [];
			// Under the result message, below its output, and not repeating the reason row above.
			const returned = (expanded: boolean) =>
				purposeRows(toolName, renderedArgs.get(toolCallId), stated, expanded)?.render(width) ?? [];

			// Build AgentToolResult from content array
			// Cast content since session storage uses generic object types
			const agentToolResult = {
				content: result as (TextContent | ImageContent)[],
				details,
				isError,
			};
			const output = agentToolResult.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
			// Once the renderer threw, both views draw the failure row; it is logged once.
			let failure: { error: unknown } | undefined;
			const draw = (expanded: boolean): string[] => {
				const last = renderedResultComponents.get(toolCallId);
				const context = createRenderContext(toolCallId, last, expanded, false, isError);
				if (!failure) {
					try {
						const component = renderResult(agentToolResult, { expanded, isPartial: false }, theme, context);
						const lines = trimRenderedResultLines(component.render(width));
						renderedResultComponents.set(toolCallId, component);
						return lines;
					} catch (error) {
						renderedResultComponents.delete(toolCallId);
						logFailure(toolName, "result", error, resultFailure !== undefined);
						failure = { error };
					}
				}
				return resultFailure!("Result", failure.error, output, { ...context, lastComponent: undefined }).render(width);
			};
			const collapsed = ansiLinesToHtml([...purpose(false), ...draw(false), ...returned(false)]);
			const expanded = ansiLinesToHtml([...purpose(true), ...draw(true), ...returned(true)]);

			return {
				...(collapsed && collapsed !== expanded ? { collapsed } : {}),
				expanded,
			};
		},
	};
}
