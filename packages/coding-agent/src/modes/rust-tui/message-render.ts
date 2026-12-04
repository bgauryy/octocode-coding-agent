/**
 * Custom messages for the terminal client: a message whose `customType` has a registered renderer (`api.renderers.message`)
 * goes out with `rendered`, the rows that renderer draws, SGR text the client draws in place of its default. The host
 * draws, the client shows rows; a message without a renderer, or whose renderer throws or draws nothing, goes out as it is.
 */

import type { ApplicationFrame, ApplicationHistory, ApplicationMessage } from "@octocodeai/octocode-contracts";
import type { MessageRenderer } from "../../core/features/index.ts";
import type { CustomMessage } from "../../core/messages.ts";
import { theme } from "../../theme/theme.ts";

/** Columns a message renders for: the client wraps a row that is wider than its transcript. */
const RENDER_WIDTH = 100;
const OUTPUT_PAD = 1;
/** Rows kept per message, so a renderer cannot flood the wire. */
const MAX_ROWS = 400;

export type FindRenderer = (customType: string) => MessageRenderer | undefined;

/** A row without the blanks a component pads it with to the render width (they may sit before a closing colour reset). */
const trimEnd = (row: string) => row.replace(/ +((?:\x1b\[[0-9;]*m)*)$/, "$1");

function draw(message: ApplicationMessage, find: FindRenderer): string[] | undefined {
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
		const rows = component?.render(RENDER_WIDTH).slice(0, MAX_ROWS).map(trimEnd);
		return rows && rows.some((row) => row.trim() !== "") ? rows : undefined;
	} catch {
		// The default drawing stands in for a renderer that fails, as in the Node UI.
		return undefined;
	}
}

export function renderMessage(message: ApplicationMessage, find: FindRenderer): ApplicationMessage {
	const rendered = draw(message, find);
	return rendered ? { ...message, rendered } : message;
}

const renderAll = (messages: ApplicationMessage[], find: FindRenderer) =>
	messages.map((message) => renderMessage(message, find));

/** `frame` with each custom message drawn by its renderer. */
export function renderFrameMessages(frame: ApplicationFrame, find: FindRenderer): ApplicationFrame {
	if (frame.type === "snapshot")
		return { ...frame, snapshot: { ...frame.snapshot, messages: renderAll(frame.snapshot.messages, find) } };
	if (frame.type !== "event") return frame;
	const { event } = frame;
	if (event.type === "message.started" || event.type === "message.completed")
		return { ...frame, event: { ...event, message: renderMessage(event.message, find) } };
	if (event.type === "session.reset")
		return { ...frame, event: { ...event, messages: renderAll(event.messages, find) } };
	return frame;
}

/** A history page with each custom message drawn by its renderer. */
export function renderHistoryMessages(page: ApplicationHistory, find: FindRenderer): ApplicationHistory {
	return { ...page, messages: renderAll(page.messages, find) };
}
