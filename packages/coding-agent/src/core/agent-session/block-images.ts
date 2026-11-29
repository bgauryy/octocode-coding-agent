import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { ImageContent, Message, TextContent } from "@octocodeai/octocode-ai/compat";
import { convertToLlm } from "../messages.ts";
import type { SettingsManager } from "../settings-manager.ts";

/** `convertToLlm` that replaces images with a text placeholder while the `blockImages` setting is on. */
export function createConvertToLlmWithBlockImages(
	settingsManager: Pick<SettingsManager, "getBlockImages">,
): (messages: AgentMessage[]) => Message[] {
	return (messages: AgentMessage[]): Message[] => {
		const converted = convertToLlm(messages);
		// Check setting dynamically so mid-session changes take effect
		if (!settingsManager.getBlockImages()) {
			return converted;
		}
		// Filter out ImageContent from all messages, replacing with text placeholder
		return converted.map((msg) => {
			if (msg.role === "user" && Array.isArray(msg.content)) return { ...msg, content: replaceImages(msg.content) };
			if (msg.role === "toolResult") return { ...msg, content: replaceImages(msg.content) };
			return msg;
		});
	};
}

const IMAGES_DISABLED = "Image reading is disabled.";

/** Replaces each image with a placeholder text, keeping one placeholder for a run of images. */
function replaceImages<T extends { type: string }>(content: T[]): Array<Exclude<T, ImageContent> | TextContent> {
	const result: Array<Exclude<T, ImageContent> | TextContent> = [];
	let previousWasPlaceholder = false;
	for (const part of content) {
		if (part.type === "image") {
			if (!previousWasPlaceholder) result.push({ type: "text", text: IMAGES_DISABLED });
			previousWasPlaceholder = true;
			continue;
		}
		const text = part as { type: string; text?: string };
		previousWasPlaceholder = text.type === "text" && text.text === IMAGES_DISABLED;
		result.push(part as Exclude<T, ImageContent>);
	}
	return result;
}
