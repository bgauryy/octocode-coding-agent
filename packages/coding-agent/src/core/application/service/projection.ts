import { keepEnds, OUTPUT_CHARS } from "@octocodeai/octocode-contracts";

/** Text blocks of a tool result (or its string content), shortened to what a frame carries. */
export function toolResultText(value: unknown): string {
	if (value && typeof value === "object" && "content" in value && typeof value.content === "string")
		return keepEnds(value.content, OUTPUT_CHARS);
	if (!value || typeof value !== "object" || !("content" in value) || !Array.isArray(value.content)) return "";
	const text = value.content
		.filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
	return keepEnds(text, OUTPUT_CHARS);
}
