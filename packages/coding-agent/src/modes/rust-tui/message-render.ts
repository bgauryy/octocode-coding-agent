/**
 * Custom messages for the terminal client: a message whose `customType` has a registered renderer (`api.renderers.message`)
 * goes out with `rendered`, the rows that renderer draws, SGR text the client draws in place of its default. The host
 * draws, the client shows rows; a message without a renderer, or whose renderer throws or draws nothing, goes out as it is.
 */

import { displayOf } from "@octocodeai/octocode-common/text";
import type { ApplicationFrame, ApplicationHistory, ApplicationMessage } from "@octocodeai/octocode-contracts";
import { contextKindOf, toneOf, withoutCompactionMarker } from "../../octocode/ui/context-row.ts";
import { customTypeLabel } from "../../core/messages.ts";
import type { MessageRenderer } from "../../core/features/index.ts";
import type { CustomMessage } from "../../core/messages.ts";
import { theme } from "../../theme/theme.ts";

/** Columns a message renders for until the client reports its terminal size. */
export const DEFAULT_RENDER_WIDTH = 100;
const OUTPUT_PAD = 1;
/** Rows kept per message, so a renderer cannot flood the wire. */
const MAX_ROWS = 400;

export type FindRenderer = (customType: string) => MessageRenderer | undefined;

/** A row without the blanks a component pads it with to the render width (they may sit before a closing colour reset). */
const trimEnd = (row: string) => row.replace(/ +((?:\x1b\[[0-9;]*m)*)$/, "$1");

function draw(message: ApplicationMessage, find: FindRenderer, width: number): string[] | undefined {
	if (message.role !== "custom" || !message.customType || message.display === false || message.rendered)
		return undefined;
	const renderer = find(message.customType);
	if (!renderer) return undefined;
	const custom: CustomMessage = {
		role: "custom",
		customType: message.customType,
		content: message.text,
		display: true,
		details: message.details,
		timestamp: message.timestamp ?? Date.now(),
	};
	try {
		const component = renderer(custom, { expanded: false, outputPad: OUTPUT_PAD }, theme);
		const rows = component?.render(width).slice(0, MAX_ROWS).map(trimEnd);
		return rows && rows.some((row) => row.trim() !== "") ? rows : undefined;
	} catch {
		// The default drawing stands in for a renderer that fails, as in the Node UI.
		return undefined;
	}
}

/**
 * A user or custom message the event loop wrapped: the origin its header names, and the text and text blocks without
 * the header. The header is the model's; the client shows the body and decides how to draw it from the origin.
 */
function withOrigin(message: ApplicationMessage): ApplicationMessage {
	if (message.role !== "user" && message.role !== "custom") return message;
	const { origin, body } = displayOf(message.text);
	// What the client draws a custom message as: its label, and whether it is context (one dim row).
	const context = message.customType ? contextKindOf(message.customType, message.text) : undefined;
	const label = message.customType ? (context?.label ?? customTypeLabel(message.customType)) : undefined;
	const tone = message.role === "custom" ? toneOf(message.details) : undefined;
	const shown = {
		...(label ? { label } : {}),
		...(context ? { collapse: context.collapse } : {}),
		...(tone ? { tone } : {}),
	};
	// What the host restored after a compaction shows without its marker (the model keeps it).
	const shownText = (text: string) =>
		context?.label === "after compaction" ? withoutCompactionMarker(displayOf(text).body) : displayOf(text).body;
	if (!origin && shownText(message.text) === message.text) return { ...message, ...shown };
	const content = message.content?.map((block) =>
		block.type === "text" ? { ...block, text: shownText(block.text) } : block,
	);
	return {
		...message,
		...shown,
		...(origin ? { origin } : {}),
		text: context?.label === "after compaction" ? withoutCompactionMarker(body) : body,
		...(content ? { content } : {}),
	};
}

function renderMessage(message: ApplicationMessage, find: FindRenderer, width: number): ApplicationMessage {
	// Renderers get the model's text, as in the Node UI; the client gets the display form.
	const rendered = draw(message, find, width);
	return withOrigin(rendered ? { ...message, rendered } : message);
}

const renderAll = (messages: ApplicationMessage[], find: FindRenderer, width: number) =>
	messages.map((message) => renderMessage(message, find, width));

/** Whether `frame` carries a message a renderer drew: the client's copy of it goes stale when the width or theme changes. */
export function carriesRendered(frame: ApplicationFrame): boolean {
	if (frame.type === "snapshot") return frame.snapshot.messages.some((message) => message.rendered);
	if (frame.type !== "event") return false;
	const { event } = frame;
	if (event.type === "message.started" || event.type === "message.completed") return Boolean(event.message.rendered);
	return event.type === "session.reset" && event.messages.some((message) => message.rendered);
}

/** `frame` with each custom message drawn by its renderer. */
export function renderFrameMessages(
	frame: ApplicationFrame,
	find: FindRenderer,
	width = DEFAULT_RENDER_WIDTH,
): ApplicationFrame {
	if (frame.type === "snapshot")
		return { ...frame, snapshot: { ...frame.snapshot, messages: renderAll(frame.snapshot.messages, find, width) } };
	if (frame.type !== "event") return frame;
	const { event } = frame;
	if (event.type === "message.started" || event.type === "message.completed")
		return { ...frame, event: { ...event, message: renderMessage(event.message, find, width) } };
	if (event.type === "session.reset")
		return { ...frame, event: { ...event, messages: renderAll(event.messages, find, width) } };
	return frame;
}

/** A history page with each custom message drawn by its renderer. */
export function renderHistoryMessages(
	page: ApplicationHistory,
	find: FindRenderer,
	width = DEFAULT_RENDER_WIDTH,
): ApplicationHistory {
	return { ...page, messages: renderAll(page.messages, find, width) };
}
