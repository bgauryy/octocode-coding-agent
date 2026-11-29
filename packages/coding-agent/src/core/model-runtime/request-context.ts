import { assertImageRequestContext } from "@octocodeai/octocode-ai/utils/image-input";
import { assertToolRequestContext } from "@octocodeai/octocode-ai/utils/tool-support";

/** Refuses, before any request, what the model cannot take: images beyond its limits, and tools when it has none. */
export function assertRequestContext(
	model: Parameters<typeof assertImageRequestContext>[0] & Parameters<typeof assertToolRequestContext>[0],
	messages: Parameters<typeof assertImageRequestContext>[1],
): void {
	assertImageRequestContext(model, messages);
	assertToolRequestContext(model, messages);
}
