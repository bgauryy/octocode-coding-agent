/**
 * Small display helpers: clearing the editor, error and warning lines, the markdown theme and transformers, tool
 * renderer lookup, the fullscreen scrollbar and PNG transcoder, and the startup display flags.
 */

import { GLYPH, type MarkdownTheme, Spacer, ThemedText } from "@octocodeai/octocode-tui";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import type { MarkdownTransformer, ToolRenderers } from "../../../core/features/index.ts";
import { withBuiltInRenderers } from "../../../octocode/files/built-in-renderers.ts";
import { itemTitle, withItemTitlesInMarkdown } from "../../../octocode/render/item-titles.ts";
import { ensurePngTranscoder as ensureSharedPngTranscoder } from "../../../utils/image-convert.ts";
import { LongResponse } from "../components/long-response.ts";
import { type StreamingMarkdownTransform, streamingMarkdownTransformer } from "../components/markdown-transform.ts";
import { STATE_COLOR } from "../../../theme/status.ts";
import { getMarkdownTheme, theme } from "../../../theme/theme.ts";
import type { ThemeColor } from "../../../theme/theme-tokens.ts";
import type { InteractiveModeHost } from "./host.ts";

/** Interactive-mode members used by the display helpers. */
type DisplayHost = Pick<
	InteractiveModeHost,
	| "chatContainer"
	| "editor"
	| "mermaidMarkdownTransformer"
	| "options"
	| "session"
	| "settingsManager"
	| "uiStore"
	| "transcriptScrollView"
	| "ui"
>;

export function getMarkdownThemeWithSettings(host: DisplayHost): MarkdownTheme {
	return {
		...getMarkdownTheme(),
		codeBlockIndent: host.settingsManager.getCodeBlockIndent(),
	};
}

export function getStartupExpansionState(host: DisplayHost): boolean {
	return host.options.verbose || host.uiStore.getState().view.toolsExpanded;
}

/** Startup header (title, version, key hints). Hidden only by quietStartup: true. */
export function shouldShowStartupHeader(host: DisplayHost): boolean {
	return host.options.verbose === true || host.settingsManager.getQuietStartup() !== true;
}

/** Startup details (model scope, loaded resources). Hidden by quietStartup: true or "header". */
export function shouldShowStartupDetails(host: DisplayHost): boolean {
	return host.options.verbose === true || host.settingsManager.getQuietStartup() === false;
}

export function applyFullscreenScrollbarSetting(host: DisplayHost): void {
	host.transcriptScrollView?.setScrollbar(host.settingsManager.getFullscreenScrollbar());
}

/** Lets feature images use the PNG transcoder; tool results register it themselves. */
export function ensurePngTranscoder(host: DisplayHost): void {
	ensureSharedPngTranscoder(() => {
		host.ui.invalidate();
		host.ui.requestRender();
	});
}

/**
 * Get a registered tool definition by name (for custom rendering).
 */
/**
 * Feature-registered definition, falling back to the built-in one. The renderer components take
 * whatever this returns, so they never reach into the tool registry themselves.
 */
export function getRegisteredToolDefinition(host: DisplayHost, toolName: string): ToolRenderers | undefined {
	return host.session.featureHost.resolveToolRenderers(toolName, () =>
		withBuiltInRenderers(toolName, host.session.getToolDefinition(toolName)),
	);
}

/** The code fence rule of `withItemTitlesInMarkdown`: a run of three or more backticks or tildes opens or closes one. */
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/**
 * Item titles for a reply that is still streaming: each finished line is titled once, with what the lines before it
 * set (the IDs already titled, an open code fence), so a frame titles only the lines it added. The result is the same
 * as titling the whole reply.
 */
function streamingItemTitles(): StreamingMarkdownTransform {
	const titled = new Set<string>();
	/** The marker of the code fence that the finished lines left open. */
	let fence: string | undefined;
	const decorate = (markdown: string, mentioned?: Set<string>): string => {
		// An ID titled in an earlier line has had its first mention. One given a title here has it now.
		const titleOf = (ref: string) => {
			if (titled.has(ref)) return undefined;
			const title = itemTitle(ref);
			if (title) mentioned?.add(ref);
			return title;
		};
		if (fence === undefined) return withItemTitlesInMarkdown(markdown, titleOf);
		// The open fence's marker line in front keeps these lines inside it; the marker line is not returned.
		const decorated = withItemTitlesInMarkdown(`${fence}\n${markdown}`, titleOf);
		return decorated.slice(decorated.indexOf("\n") + 1);
	};
	return {
		commit(lines, context) {
			if (context.messageType !== "assistant") return lines;
			const mentioned = new Set<string>();
			const decorated = decorate(lines, mentioned);
			for (const ref of mentioned) titled.add(ref);
			for (const line of lines.split("\n")) {
				const marker = FENCE.exec(line)?.[1];
				if (marker && fence === undefined) fence = marker;
				else if (marker && marker[0] === fence?.[0] && marker.length >= fence.length) fence = undefined;
			}
			return decorated;
		},
		peek: (line, context) => (context.messageType === "assistant" ? decorate(line) : line),
	};
}

/** A backlog ID in a reply is drawn with its title (`B12 “Title”`) at its first mention; the stored reply is unchanged. */
const itemTitleTransformer: MarkdownTransformer = streamingMarkdownTransformer(
	(markdown, context) =>
		context.messageType === "assistant" ? withItemTitlesInMarkdown(markdown, itemTitle) : markdown,
	streamingItemTitles,
);

export function getMarkdownTransformers(host: DisplayHost): MarkdownTransformer[] {
	return [itemTitleTransformer, host.mermaidMarkdownTransformer];
}

/** Empties the prompt; a non-empty draft is kept in prompt history first, so Up brings it back. */
export function clearEditor(host: DisplayHost): void {
	const draft = host.editor.getExpandedText?.() ?? host.editor.getText();
	if (draft.trim()) host.editor.addToHistory?.(draft);
	host.editor.setText("");
	host.ui.requestRender();
}

/**
 * Transcript notices: one `<glyph> <sentence>` line. The one mark says the state in its colour (`STATE_COLOR`;
 * `warning` is the risk colour): `✓` success, `⚠` warning, `✗` error.
 */
type NoticeKind = "info" | "success" | "warning" | "error";

const NOTICE_MARK: Record<NoticeKind, { label: string; color: ThemeColor }> = {
	info: { label: "System ·", color: "accent" },
	success: { label: GLYPH.done, color: STATE_COLOR.done },
	warning: { label: GLYPH.warning, color: "warning" },
	error: { label: GLYPH.failed, color: STATE_COLOR.failed },
};

/** Notices (like `/status` or `/usage`) stay readable up to 60 lines before folding. */
const NOTICE_FOLD_THRESHOLD = 60;

/** A notice at the transcript's left pad, with a textual or symbolic label that remains visible without color. */
export function noticeLine(kind: NoticeKind, message: string, pad: number, expanded = false): LongResponse {
	const { label: glyph, color } = NOTICE_MARK[kind];
	// Messages often carry tool or provider output (gh stderr, feature errors); none of it may drive the terminal.
	const text = sanitizeTerminalText(message);
	// An error must stand out whole; elsewhere the mark carries the state, so a long warning is no wall of amber.
	const paint = () =>
		kind === "error" ? theme.fg(color, `${glyph} ${text}`) : `${theme.fg(color, glyph)} ${theme.fg("text", text)}`;
	// A wrapped line keeps the indent of the line it continues: a report's indented rows (`/usage`, `/status`) stay
	// readable at any width, and a marked first line hangs under its text.
	const body = new ThemedText(paint, pad, 0);
	body.setHangingIndent(true);
	return new LongResponse(body, expanded, undefined, false, undefined, NOTICE_FOLD_THRESHOLD);
}

/**
 * Warnings, errors and cancellations shown per host: a command that showed one did not do what was asked
 * (`problemsShown`).
 */
const problems = new WeakMap<object, number>();

/** How many warnings, errors and cancellations `host` has shown; a command compares it before and after it runs. */
export function problemsShown(host: object): number {
	return problems.get(host) ?? 0;
}

/** Counts a notice that says the command did not do its job; warnings and errors count themselves. */
export const countProblem = (host: object) => void problems.set(host, problemsShown(host) + 1);

export function showError(host: DisplayHost, errorMessage: string): void {
	countProblem(host);
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(noticeLine("error", errorMessage, host.uiStore.getState().view.outputPad));
	host.ui.requestRender();
}

export function showWarning(host: DisplayHost, warningMessage: string): void {
	countProblem(host);
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(noticeLine("warning", warningMessage, host.uiStore.getState().view.outputPad));
	host.ui.requestRender();
}
