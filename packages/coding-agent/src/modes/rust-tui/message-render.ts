/**
 * Custom messages for the terminal client: a message whose `customType` has a registered renderer (`api.renderers.message`)
 * goes out with `cards`, the tool-style cards that renderer describes. The host describes, the client draws and wraps at
 * its own width; a message without a renderer, or whose renderer throws or describes nothing, goes out as it is.
 */

import { displayOf } from "@octocodeai/octocode-common/text";
import type {
	ApplicationFrame,
	ApplicationHistory,
	ApplicationMessage,
	ToolDisplay,
} from "@octocodeai/octocode-contracts";
import { contextKindOf, toneOf, withoutCompactionMarker } from "../../octocode/ui/context-row.ts";
import { customTypeLabel } from "../../core/messages.ts";
import type { MessageRenderer } from "../../core/features/index.ts";
import type { CustomMessage } from "../../core/messages.ts";

/** Cards kept per message, so a renderer cannot flood the wire. */
const MAX_CARDS = 50;

export type FindRenderer = (customType: string) => MessageRenderer | undefined;
type RendererErrorHandler = (customType: string, error: unknown) => void;

function draw(
	message: ApplicationMessage,
	find: FindRenderer,
	onError?: RendererErrorHandler,
): ToolDisplay[] | undefined {
	if (message.role !== "custom" || !message.customType || message.display === false || message.cards) return undefined;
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
		const drawn = renderer(custom);
		const cards = (Array.isArray(drawn) ? drawn : drawn ? [drawn] : []).slice(0, MAX_CARDS);
		return cards.length > 0 ? cards : undefined;
	} catch (error) {
		// The default drawing stands in for a renderer that fails; report once per customType when wired.
		onError?.(message.customType, error);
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
	const hasShown = label !== undefined || context !== undefined || tone !== undefined;
	const stripMarker = (raw: string) => (context?.label === "after compaction" ? withoutCompactionMarker(raw) : raw);
	// What the host restored after a compaction shows without its marker (the model keeps it).
	const shownBody = stripMarker(body);
	if (!origin && shownBody === message.text) {
		if (!hasShown) return message;
		return {
			...message,
			...(label ? { label } : {}),
			...(context ? { collapse: context.collapse } : {}),
			...(tone ? { tone } : {}),
		};
	}
	const content = message.content?.map((block) =>
		block.type === "text"
			? { ...block, text: block.text === message.text ? shownBody : stripMarker(displayOf(block.text).body) }
			: block,
	);
	return {
		...message,
		...(label ? { label } : {}),
		...(context ? { collapse: context.collapse } : {}),
		...(tone ? { tone } : {}),
		...(origin ? { origin } : {}),
		text: shownBody,
		...(content ? { content } : {}),
	};
}

function renderMessage(
	message: ApplicationMessage,
	find: FindRenderer,
	onError?: RendererErrorHandler,
): ApplicationMessage {
	// Renderers get the model's text; the client gets the display form.
	const cards = draw(message, find, onError);
	return withOrigin(cards ? { ...message, cards } : message);
}

function renderAll(
	messages: ApplicationMessage[],
	find: FindRenderer,
	onError?: RendererErrorHandler,
): ApplicationMessage[] {
	let changed = false;
	const out: ApplicationMessage[] = [];
	for (const message of messages) {
		const rendered = renderMessage(message, find, onError);
		out.push(rendered);
		if (rendered !== message) changed = true;
	}
	return changed ? out : messages;
}

/** `frame` with each custom message described by its renderer; preserves reference identity when unchanged. */
export function renderFrameMessages(
	frame: ApplicationFrame,
	find: FindRenderer,
	onError?: RendererErrorHandler,
): ApplicationFrame {
	if (frame.type === "snapshot") {
		const messages = renderAll(frame.snapshot.messages, find, onError);
		return messages === frame.snapshot.messages ? frame : { ...frame, snapshot: { ...frame.snapshot, messages } };
	}
	if (frame.type !== "event") return frame;
	const { event } = frame;
	if (event.type === "message.started" || event.type === "message.completed") {
		const message = renderMessage(event.message, find, onError);
		return message === event.message ? frame : { ...frame, event: { ...event, message } };
	}
	if (event.type === "session.reset") {
		const messages = renderAll(event.messages, find, onError);
		return messages === event.messages ? frame : { ...frame, event: { ...event, messages } };
	}
	return frame;
}

/** A history page with each custom message described by its renderer. */
export function renderHistoryMessages(
	page: ApplicationHistory,
	find: FindRenderer,
	onError?: RendererErrorHandler,
): ApplicationHistory {
	const messages = renderAll(page.messages, find, onError);
	return messages === page.messages ? page : { ...page, messages };
}
